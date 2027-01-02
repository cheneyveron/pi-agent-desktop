import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { writePrivateFileAtomicSync } from "./atomic-file";
import {
  emptyDoc,
  isRecord,
  live,
  mergeDocs,
  parseDocWith,
  sha256,
  SharedSet,
  SharedSetError,
  stable,
  type SharedGroup,
  type SharedItem as SetItem,
  type SharedSetAnswer,
  type SharedSetConfig,
  type SharedSetDoc,
  type SharedSetWriteContext,
  type SharedSetAfterWriteContext,
  type SharedSetAnswerEntry,
} from "./shared-set";

/**
 * One set of models for the device group (docs/remote-relay.md, "Shared models").
 *
 * When the group shares its models, every computer of it holds the same API
 * keys, custom providers (models.json), downloaded catalogs, enabled models and
 * default model, in its own files, and a change made on any of them reaches the
 * others. No computer is the source: each value carries who set it last and a
 * counter, and the later one wins wherever two computers meet, value by value.
 * So two computers that changed different things while apart both keep their
 * change.
 *
 * Subscription sign-ins are not copied. Their refresh tokens are single-use, so
 * two computers refreshing would sign each other out. A computer uses its own
 * sign-in where it has one; where it has none, it borrows the current access
 * token from a computer of the group that is signed in and online, and asks
 * again before that token runs out. It never sees a refresh token.
 *
 * Everything travels through the encrypted relay sessions between the
 * computers. `<agent dir>/pi-web/shared-models.json` (private) holds what this
 * computer knows of the group's set, `pi-web/shared-models/sign-ins.json` the
 * borrowed tokens, so sessions keep working through a restart while the other
 * computer is briefly away, for as long as the tokens last.
 * `pi-web/shared-models-replaced.json` keeps what this computer's files held
 * where the set replaced it, from the last time it came to a set.
 *
 * The protocol and round rules live in lib/shared-set.ts, shared with shared
 * subagent profiles (lib/shared-subagents.ts).
 */

/** The settings.json keys that are part of "the models": which are shown, and the default. */
export interface ModelSettings {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  enabledModels?: string[];
}

export type SharedItem = SetItem;
export type SharedDoc = SharedSetDoc;
export type { SharedGroup };
export { sha256, stable, emptyDoc, mergeDocs };

export interface SharedModelsStatus {
  on: boolean;
  syncedAt: number | null;
  error: string | null;
  borrowed: BorrowedSignIn[];
}

/** What a computer knows of the group's set. Item keys: `key:<provider>` (an API
 * key credential), `models` (models.json as text), `store` (sha256 of
 * models-store.json), `default` ({ provider, model }), `thinking` (the default
 * thinking level), `enabled` (the enabled models; null: all). */
export function emptyDocModel(): SharedDoc {
  return emptyDoc();
}

export { emptyDoc as sharedEmptyDoc };

/** This computer's own files, as far as they are part of the set. */
export interface LocalModels {
  /** The API keys in auth.json, by provider. */
  apiKeys: Record<string, Credential>;
  /** Providers auth.json holds anything else for: this computer's own sign-ins. */
  signedIn: string[];
  /** models.json as it is on disk; null when there is none. */
  modelsJson: string | null;
  /** sha256 of models-store.json (downloaded catalogs); null when there is none. */
  modelsStoreHash: string | null;
  settings: ModelSettings;
}

export interface LocalModelFiles {
  /** Synchronous: a round reads, compares and decides without anything changing under it. */
  read(): LocalModels;
  /** In one write. A provider with a sign-in is left alone (lib/provider-credential-store.ts). */
  writeApiKeys(set: Record<string, Credential>, remove: string[]): Promise<void>;
  writeModelsJson(text: string | null): void | Promise<void>;
  writeModelsStore(text: string | null): void | Promise<void>;
  /** Write these keys to the global settings.json; an absent key leaves the file. */
  writeSettings(settings: ModelSettings): Promise<void>;
  /** This computer's own sign-ins as another computer may have them: renewed if about to run out, never the refresh token. */
  signIns(): Promise<Record<string, Credential>>;
}

/** What a computer answers another computer of its group (`GET /api/models/shared`). */
export interface SharedAnswer extends SharedSetAnswer {
  /** Its own sign-ins, to borrow; empty while the group does not share. */
  signIns: Record<string, Credential>;
}

export interface BorrowedSignIn {
  provider: string;
  /** The computer it comes from. */
  from: string;
  fromName: string;
}

const MAX_MODELS_JSON = 4 * 1024 * 1024;
const MAX_STORE = 32 * 1024 * 1024;
const FIXED_KEYS = ["models", "store", "default", "thinking", "enabled"] as const;
const KEY_PREFIX = "key:";

const FRESH_MS = 60_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const MIN_FORCED_GAP_MS = 2_000;
/** The SDK refreshes a sign-in with less than this left (pi-ai, auth/resolve.js). */
const OAUTH_MINIMUM_VALIDITY_MS = 5 * 60_000;

function parseApiKey(value: unknown): Credential | null {
  if (!isRecord(value) || value.type !== "api_key") return null;
  if (value.key !== undefined && typeof value.key !== "string") return null;
  if (value.env !== undefined && !isRecord(value.env)) return null;
  return value as unknown as Credential;
}

/** A sign-in as another computer of the group may have it: never the refresh token. */
export function shareableSignIn(value: unknown): Credential | null {
  if (!isRecord(value) || value.type !== "oauth") return null;
  if (typeof value.access !== "string" || typeof value.expires !== "number" || !Number.isFinite(value.expires)) return null;
  // Whatever was sent, the borrower keeps no refresh token: it must never be the one to refresh.
  return { ...value, refresh: "" } as unknown as Credential;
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

/** The value of one model item as this version understands it; undefined when it does not. */
export function parseModelItemValue(key: string, value: unknown): unknown {
  if (value === null) return null;
  if (key.startsWith(KEY_PREFIX)) return key.length > KEY_PREFIX.length && key.length <= 260 ? parseApiKey(value) ?? undefined : undefined;
  if (key === "models") return typeof value === "string" && value.length <= MAX_MODELS_JSON ? value : undefined;
  if (key === "store") return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : undefined;
  if (key === "default") {
    const parsed = parseModelSettings(isRecord(value) ? { defaultProvider: value.provider, defaultModel: value.model } : null);
    return parsed.defaultProvider || parsed.defaultModel ? { provider: parsed.defaultProvider, model: parsed.defaultModel } : undefined;
  }
  if (key === "thinking") return parseModelSettings({ defaultThinkingLevel: value }).defaultThinkingLevel;
  if (key === "enabled") return parseModelSettings({ enabledModels: value }).enabledModels;
  return undefined;
}

export function parseSharedDoc(value: unknown): SharedDoc | null {
  return parseDocWith(value, parseModelItemValue);
}

/** What another computer sent, or null when it is not an answer this version understands. */
export function parseSharedAnswer(value: unknown): SharedAnswer | null {
  if (!isRecord(value) || value.v !== 2) return null;
  const doc = parseSharedDoc(value.doc);
  if (!doc) return null;
  const signIns: Record<string, Credential> = {};
  if (isRecord(value.signIns) && doc.on.value === true) {
    for (const [provider, entry] of Object.entries(value.signIns)) {
      if (!provider || provider.length > 256) continue;
      const credential = shareableSignIn(entry);
      if (credential) signIns[provider] = credential;
    }
  }
  return { v: 2, computer: typeof value.computer === "string" ? value.computer.slice(0, 80) : "", doc, signIns };
}

/** This computer's files as item values; a key with nothing behind it is absent. */
function localValues(local: LocalModels): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [provider, credential] of Object.entries(local.apiKeys)) values[`${KEY_PREFIX}${provider}`] = credential;
  if (local.modelsJson !== null) values.models = local.modelsJson;
  if (local.modelsStoreHash !== null) values.store = local.modelsStoreHash;
  const { defaultProvider, defaultModel, defaultThinkingLevel, enabledModels } = local.settings;
  if (defaultProvider || defaultModel) values.default = { provider: defaultProvider, model: defaultModel };
  if (defaultThinkingLevel) values.thinking = defaultThinkingLevel;
  if (enabledModels) values.enabled = enabledModels;
  return values;
}

/** Whether `key` is the API key of a provider this computer is signed in to: its sign-in stands in front of the group's key. */
function shadowedBy(signedIn: ReadonlySet<string>, key: string): boolean {
  return key.startsWith(KEY_PREFIX) && signedIn.has(key.slice(KEY_PREFIX.length));
}

export class SharedModelsError extends SharedSetError {}

export interface SharedModelsDeps {
  /** `<agent dir>/pi-web`. */
  dir: string;
  /**
   * This computer's device group as it is now. Null: it is in none. Undefined:
   * not known right now (the relay connection is not up), so nothing is decided.
   */
  group(): SharedGroup | null | undefined;
  /** `GET /api/models/shared` of that computer, as parsed JSON; null when it cannot be reached or refuses. */
  fetchAnswer(peer: string): Promise<unknown | null>;
  /** `GET /api/models/shared/store` of that computer: its models-store.json; null when unavailable. */
  fetchStore(peer: string): Promise<string | null>;
  /** Tell that computer there is news here, so it asks now instead of when it next needs a model. */
  poke?(peer: string): void;
  local: LocalModelFiles;
  /**
   * After what the model lists are built from changed. "mode": the group
   * started or stopped sharing, so the credential store of the model runtime
   * changes; "data": values or borrowed sign-ins did.
   */
  changed?(kind: "mode" | "data"): void;
  now?(): number;
}

interface Borrowed {
  credential: Credential;
  from: string;
  fromName: string;
}

/** This computer's part in the group's one set of models. */
export class SharedModels extends SharedSet<LocalModels, SharedAnswer> {
  private readonly deps: SharedModelsDeps;
  private borrowedCache: Record<string, Borrowed> | undefined;
  /** What 0.9.9 kept of this computer's own choices while it took its models from another; put back once. */
  private legacy: ModelSettings | null = null;
  private pendingStoreText: string | null = null;

  constructor(deps: SharedModelsDeps) {
    const config: SharedSetConfig<LocalModels> = {
      dir: deps.dir,
      stateFile: "shared-models.json",
      label: "models",
      fixedKeys: FIXED_KEYS,
      group: deps.group,
      fetchAnswer: deps.fetchAnswer,
      poke: deps.poke,
      changed: deps.changed,
      now: deps.now,
      local: {
        read: () => deps.local.read(),
        values: localValues,
        ignoredKey: (local, key) => shadowedBy(new Set(local.signedIn), key),
      },
    };
    super(config);
    this.deps = deps;
  }

  protected override errorFor(message: string): Error {
    return new SharedModelsError(message);
  }

  protected override parseItemValue(key: string, value: unknown): unknown {
    return parseModelItemValue(key, value);
  }

  protected override parseAnswerValue(raw: unknown): SharedAnswer | null {
    return parseSharedAnswer(raw);
  }

  protected override async buildAnswerExtra(_group: SharedGroup, doc: SharedDoc): Promise<Record<string, unknown>> {
    const on = doc.on.value === true;
    return { signIns: on ? await this.deps.local.signIns() : {} };
  }

  private get borrowedDir(): string { return join(this.deps.dir, "shared-models"); }
  private get borrowedFile(): string { return join(this.borrowedDir, "sign-ins.json"); }

  protected override handleLegacyState(value: unknown): void {
    if (isRecord(value) && typeof value.source === "string") {
      // 0.9.9: this computer took its models from one other computer. That is over;
      // its own choices come back, and the copy of the other computer's files goes.
      this.legacy = parseModelSettings(value.previous);
      rmSync(this.stateFile, { force: true });
      rmSync(this.borrowedDir, { recursive: true, force: true });
    }
  }

  private loadBorrowed(): Record<string, Borrowed> {
    if (this.borrowedCache) return this.borrowedCache;
    const out: Record<string, Borrowed> = {};
    try {
      const value: unknown = JSON.parse(readFileSync(this.borrowedFile, "utf8"));
      if (isRecord(value)) {
        for (const [provider, entry] of Object.entries(value)) {
          if (!isRecord(entry) || typeof entry.from !== "string") continue;
          const credential = shareableSignIn(entry.credential);
          if (credential) out[provider] = { credential, from: entry.from, fromName: typeof entry.fromName === "string" ? entry.fromName : "" };
        }
      }
    } catch { /* none borrowed */ }
    this.borrowedCache = out;
    return out;
  }

  /** Returns whether anything changed. */
  private setBorrowed(next: Record<string, Borrowed>): boolean {
    if (stable(next) === stable(this.loadBorrowed())) return false;
    this.borrowedCache = next;
    if (Object.keys(next).length === 0) {
      rmSync(this.borrowedDir, { recursive: true, force: true });
    } else {
      mkdirSync(this.borrowedDir, { recursive: true, mode: 0o700 });
      writePrivateFileAtomicSync(this.borrowedFile, JSON.stringify(next));
    }
    return true;
  }

  protected override setBorrowedOnForget(): void {
    this.setBorrowed({});
  }

  /** The computer whose sign-in for `provider` this computer uses; null when it uses none of another computer's. */
  borrowedFrom(provider: string): { id: string; name: string } | null {
    const entry = this.isOn() ? this.loadBorrowed()[provider] : undefined;
    return entry ? { id: entry.from, name: entry.fromName } : null;
  }

  override status(): SharedModelsStatus {
    const base = super.status();
    const on = base.on;
    return {
      on,
      syncedAt: base.syncedAt,
      error: base.error,
      borrowed: on ? Object.entries(this.loadBorrowed()).map(([provider, entry]) => ({ provider, from: entry.from, fromName: entry.fromName })) : [],
    };
  }

  protected override async beforeRound(): Promise<void> {
    if (this.legacy) {
      const previous = this.legacy;
      this.legacy = null;
      await this.deps.local.writeSettings(previous);
    }
  }

  protected override restoreShadowedKeys(local: LocalModels, shadowed: readonly string[], doc: SharedDoc, apply: Map<string, unknown>): void {
    const signedIn = new Set(local.signedIn);
    for (const provider of shadowed) {
      const key = `${KEY_PREFIX}${provider}`;
      if (!signedIn.has(provider) && live(doc, key) !== null) apply.set(key, live(doc, key));
    }
  }

  protected override shadowedKeys(local: LocalModels, doc: SharedDoc): string[] {
    return local.signedIn.filter((provider) => live(doc, `${KEY_PREFIX}${provider}`) !== null);
  }

  protected override async prepareWrite(ctx: SharedSetWriteContext<LocalModels, SharedAnswer>): Promise<SharedDoc> {
    // The catalogs travel apart from their hash. Without the file that hash
    // names, this computer does not take that value yet: the next round asks again.
    let doc = ctx.doc;
    this.pendingStoreText = null;
    const storeHash = ctx.apply.get("store");
    if (typeof storeHash === "string") {
      let storeText: string | null = null;
      for (const entry of ctx.answers) {
        if (!entry.answer || live(entry.answer.doc, "store") !== storeHash) continue;
        const text = await this.deps.fetchStore(entry.peer.id).catch(() => null);
        if (text !== null && text.length <= MAX_STORE && sha256(text) === storeHash) {
          storeText = text;
          break;
        }
      }
      if (storeText === null) {
        ctx.apply.delete("store");
        const items = { ...doc.items };
        if (ctx.mine.items.store) items.store = ctx.mine.items.store;
        else delete items.store;
        doc = { ...doc, items };
      } else {
        this.pendingStoreText = storeText;
      }
    }
    return doc;
  }

  protected override async writeApply(apply: Map<string, unknown>, ctx: SharedSetWriteContext<LocalModels, SharedAnswer>): Promise<void> {
    const local = ctx.local;
    const set: Record<string, Credential> = {};
    const remove: string[] = [];
    for (const [key, value] of apply) {
      if (!key.startsWith(KEY_PREFIX)) continue;
      const provider = key.slice(KEY_PREFIX.length);
      if (value === null) remove.push(provider);
      else set[provider] = value as Credential;
    }
    if (Object.keys(set).length > 0 || remove.length > 0) await this.deps.local.writeApiKeys(set, remove);
    if (apply.has("models")) await this.deps.local.writeModelsJson(apply.get("models") as string | null);
    if (apply.has("store")) await this.deps.local.writeModelsStore(apply.get("store") === null ? null : this.pendingStoreText);
    this.pendingStoreText = null;
    if (apply.has("default") || apply.has("thinking") || apply.has("enabled")) {
      // All four keys go to the file together; the ones not changing keep this computer's value.
      const settings: ModelSettings = { ...local.settings };
      if (apply.has("default")) {
        const value = apply.get("default") as { provider?: string; model?: string } | null;
        settings.defaultProvider = value?.provider;
        settings.defaultModel = value?.model;
      }
      if (apply.has("thinking")) settings.defaultThinkingLevel = (apply.get("thinking") as string | null) ?? undefined;
      if (apply.has("enabled")) settings.enabledModels = (apply.get("enabled") as string[] | null) ?? undefined;
      await this.deps.local.writeSettings(settings);
    }
  }

  protected override async afterWrite(ctx: SharedSetAfterWriteContext<LocalModels, SharedAnswer>): Promise<boolean> {
    let changed = false;
    if (ctx.on) {
      const mineNow = new Set([...Object.keys(ctx.after.apiKeys), ...ctx.after.signedIn]);
      const answered = new Set(ctx.answers.filter((entry) => entry.answer).map((entry) => entry.peer.id));
      const before = this.loadBorrowed();
      const next: Record<string, Borrowed> = {};
      // The computer a sign-in was borrowed from stays the one asked, while it still gives it.
      for (const [provider, entry] of Object.entries(before)) {
        if (!mineNow.has(provider) && !answered.has(entry.from) && ctx.group.peers.some((peer) => peer.id === entry.from)) next[provider] = entry;
      }
      const prefer = (entry: SharedSetAnswerEntry<SharedAnswer>, provider: string) => before[provider]?.from === entry.peer.id ? 0 : 1;
      for (const entry of ctx.answers) {
        if (!entry.answer) continue;
        for (const [provider, credential] of Object.entries(entry.answer.signIns)) {
          if (mineNow.has(provider)) continue;
          if (next[provider] && prefer(entry, provider) > 0) continue;
          next[provider] = { credential, from: entry.peer.id, fromName: entry.answer.computer || entry.peer.name };
        }
      }
      if (this.setBorrowed(next)) changed = true;
    } else if (this.setBorrowed({})) {
      changed = true;
    }
    return changed;
  }

  /**
   * The model runtime's credential store while the group shares: this
   * computer's auth.json, and behind it the sign-ins borrowed from other
   * computers. A borrowed sign-in is never written or refreshed here: when the
   * runtime comes to renew one, the computer it is from is asked for its
   * current token.
   */
  credentialStore(own: CredentialStore): CredentialStore {
    const borrowed = (providerId: string): Borrowed | undefined => this.isOn() ? this.loadBorrowed()[providerId] : undefined;
    return {
      read: async (providerId, options) => {
        const mine = await own.read(providerId, options);
        if (mine) return mine;
        void this.sync(FRESH_MS);
        return borrowed(providerId)?.credential;
      },
      list: async (options) => {
        const mine = await own.list(options);
        if (!this.isOn()) return mine;
        const have = new Set(mine.map((entry) => entry.providerId));
        return [...mine, ...Object.entries(this.loadBorrowed()).filter(([providerId]) => !have.has(providerId)).map(([providerId, entry]) => ({ providerId, type: entry.credential.type }))];
      },
      modify: async (providerId, fn, options) => {
        if (await own.read(providerId, options) || !borrowed(providerId)) return own.modify(providerId, fn, options);
        await this.sync(0);
        const entry = borrowed(providerId);
        // Gone meanwhile (signed out there, or this computer signed in itself): its own store decides.
        if (!entry) return own.modify(providerId, fn, options);
        const current = entry.credential;
        // The runtime is here because the token is about to run out. If the other
        // computer could not give a fresh one, say so: letting the runtime try a
        // refresh would only send the provider a request without a refresh token.
        if (current.type === "oauth" && this.now() + OAUTH_MINIMUM_VALIDITY_MS >= current.expires) {
          throw new SharedModelsError(
            `The sign-in for ${providerId} is on ${entry.fromName || "another computer"}, which did not give a current one. It may be offline or signed out. Sign in on this computer to use ${providerId} without it.`,
          );
        }
        const next = await fn(current);
        if (next === undefined || stable(next) === stable(current)) return current;
        // A new credential for a provider this computer only borrowed: its own from now on.
        return own.modify(providerId, async () => next, options);
      },
      delete: (providerId, options) => own.delete(providerId, options),
    };
  }
}

export { FRESH_MS, RETRY_AFTER_FAILURE_MS, MIN_FORCED_GAP_MS };
