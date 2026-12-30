import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { writePrivateFileAtomicSync } from "./atomic-file";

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
 */

/** The settings.json keys that are part of "the models": which are shown, and the default. */
export interface ModelSettings {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  enabledModels?: string[];
}

/** One value of the set: `value` null means removed. Later is a higher `n`, then the higher `by`. */
export interface SharedItem {
  value: unknown;
  n: number;
  /** The computer that set it. */
  by: string;
}

/**
 * What a computer knows of the group's set. Item keys: `key:<provider>` (an API
 * key credential), `models` (models.json as text), `store` (sha256 of
 * models-store.json), `default` ({ provider, model }), `thinking` (the default
 * thinking level), `enabled` (the enabled models; null: all).
 */
export interface SharedDoc {
  /** Whether the group shares (`value` true), and since when: an item older than this stamp is dead. */
  on: SharedItem;
  items: Record<string, SharedItem>;
  /** The highest counter seen anywhere. */
  clock: number;
}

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

export interface SharedGroup {
  /** The device group (account) id. */
  id: string;
  /** This computer. */
  self: string;
  name: string;
  /** The other computers. */
  peers: { id: string; name: string; online: boolean }[];
}

/** What a computer answers another computer of its group (`GET /api/models/shared`). */
export interface SharedAnswer {
  v: 2;
  computer: string;
  doc: SharedDoc;
  /** Its own sign-ins, to borrow; empty while the group does not share. */
  signIns: Record<string, Credential>;
}

export interface BorrowedSignIn {
  provider: string;
  /** The computer it comes from. */
  from: string;
  fromName: string;
}

export interface SharedModelsStatus {
  on: boolean;
  /** Epoch ms of the last round with the other computers; null before the first. */
  syncedAt: number | null;
  /** What went wrong in the last round; null when nothing did. */
  error: string | null;
  borrowed: BorrowedSignIn[];
}

const MAX_MODELS_JSON = 4 * 1024 * 1024;
const MAX_STORE = 32 * 1024 * 1024;
const MAX_ITEMS = 2000;
const COMPUTER_ID = /^[A-Za-z0-9_-]{16,64}$/;
const HASH = /^[0-9a-f]{64}$/;
const FIXED_KEYS = ["models", "store", "default", "thinking", "enabled"] as const;
const KEY_PREFIX = "key:";

const FRESH_MS = 60_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const MIN_FORCED_GAP_MS = 2_000;
/** The SDK refreshes a sign-in with less than this left (pi-ai, auth/resolve.js). */
const OAUTH_MINIMUM_VALIDITY_MS = 5 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** JSON with object keys in order, so equal values are equal text whatever wrote them. */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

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

/** The value of one item as this version understands it; undefined when it does not. */
function parseItemValue(key: string, value: unknown): unknown {
  if (value === null) return null;
  if (key.startsWith(KEY_PREFIX)) return key.length > KEY_PREFIX.length && key.length <= 260 ? parseApiKey(value) ?? undefined : undefined;
  if (key === "models") return typeof value === "string" && value.length <= MAX_MODELS_JSON ? value : undefined;
  if (key === "store") return typeof value === "string" && HASH.test(value) ? value : undefined;
  if (key === "default") {
    const parsed = parseModelSettings(isRecord(value) ? { defaultProvider: value.provider, defaultModel: value.model } : null);
    return parsed.defaultProvider || parsed.defaultModel ? { provider: parsed.defaultProvider, model: parsed.defaultModel } : undefined;
  }
  if (key === "thinking") return parseModelSettings({ defaultThinkingLevel: value }).defaultThinkingLevel;
  if (key === "enabled") return parseModelSettings({ enabledModels: value }).enabledModels;
  return undefined;
}

function parseItem(key: string, raw: unknown): SharedItem | null {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.n) || (raw.n as number) < 0) return null;
  if (typeof raw.by !== "string" || !(COMPUTER_ID.test(raw.by) || (raw.by === "" && raw.n === 0))) return null;
  const value = key === "on" ? (typeof raw.value === "boolean" ? raw.value : undefined) : parseItemValue(key, raw.value);
  if (value === undefined) return null;
  return { value, n: raw.n as number, by: raw.by };
}

const NEVER: SharedItem = { value: false, n: 0, by: "" };

export function emptyDoc(): SharedDoc {
  return { on: NEVER, items: {}, clock: 0 };
}

function isOn(doc: SharedDoc): boolean {
  return doc.on.value === true;
}

function later(a: SharedItem, b: SharedItem): boolean {
  return a.n > b.n || (a.n === b.n && a.by > b.by);
}

/** Without what no longer counts: everything while the group does not share, and items from before it started to. */
function pruned(doc: SharedDoc): SharedDoc {
  const items: Record<string, SharedItem> = {};
  let clock = Math.max(doc.clock, doc.on.n);
  for (const [key, item] of Object.entries(doc.items)) {
    clock = Math.max(clock, item.n);
    if (isOn(doc) && item.n >= doc.on.n) items[key] = item;
  }
  return { on: doc.on, items, clock };
}

export function parseSharedDoc(value: unknown): SharedDoc | null {
  if (!isRecord(value) || !isRecord(value.items)) return null;
  const on = parseItem("on", value.on);
  if (!on) return null;
  const entries = Object.entries(value.items);
  if (entries.length > MAX_ITEMS) return null;
  const items: Record<string, SharedItem> = {};
  for (const [key, raw] of entries) {
    // An item this version does not understand is left out, not refused: a newer computer may know more kinds.
    const item = parseItem(key, raw);
    if (item) items[key] = item;
  }
  const clock = Number.isSafeInteger(value.clock) && (value.clock as number) >= 0 ? value.clock as number : 0;
  return pruned({ on, items, clock });
}

/** What another computer sent, or null when it is not an answer this version understands. */
export function parseSharedAnswer(value: unknown): SharedAnswer | null {
  if (!isRecord(value) || value.v !== 2) return null;
  const doc = parseSharedDoc(value.doc);
  if (!doc) return null;
  const signIns: Record<string, Credential> = {};
  if (isRecord(value.signIns) && isOn(doc)) {
    for (const [provider, entry] of Object.entries(value.signIns)) {
      if (!provider || provider.length > 256) continue;
      const credential = shareableSignIn(entry);
      if (credential) signIns[provider] = credential;
    }
  }
  return { v: 2, computer: typeof value.computer === "string" ? value.computer.slice(0, 80) : "", doc, signIns };
}

/** Both computers' knowledge in one: of every value, the one set later. */
export function mergeDocs(a: SharedDoc, b: SharedDoc): SharedDoc {
  const items: Record<string, SharedItem> = { ...a.items };
  for (const [key, item] of Object.entries(b.items)) {
    const mine = items[key];
    if (!mine || later(item, mine)) items[key] = item;
  }
  return pruned({ on: later(b.on, a.on) ? b.on : a.on, items, clock: Math.max(a.clock, b.clock) });
}

function live(doc: SharedDoc, key: string): unknown {
  const item = isOn(doc) ? doc.items[key] : undefined;
  return item && item.n >= doc.on.n ? item.value : null;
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

function keysOf(...sources: Record<string, unknown>[]): string[] {
  const keys = new Set<string>(FIXED_KEYS);
  for (const source of sources) for (const key of Object.keys(source)) keys.add(key);
  return [...keys];
}

/** Whether `key` is the API key of a provider this computer is signed in to: its sign-in stands in front of the group's key. */
function shadowedBy(signedIn: ReadonlySet<string>, key: string): boolean {
  return key.startsWith(KEY_PREFIX) && signedIn.has(key.slice(KEY_PREFIX.length));
}

export class SharedModelsError extends Error {}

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

interface State {
  group: string;
  doc: SharedDoc;
  /** Each value of this computer's files when they were last compared, as `stable` text: a difference is a change made here. */
  seen: Record<string, string>;
  /** Providers whose group API key stood behind a sign-in of this computer then. */
  shadowed: string[];
}

interface Borrowed {
  credential: Credential;
  from: string;
  fromName: string;
}

/** This computer's part in the group's one set of models. */
export class SharedModels {
  private readonly deps: SharedModelsDeps;
  private stateCache: State | null | undefined;
  private borrowedCache: Record<string, Borrowed> | undefined;
  /** What 0.9.9 kept of this computer's own choices while it took its models from another; put back once. */
  private legacy: ModelSettings | null = null;
  private syncedAt: number | null = null;
  private attemptedAt = 0;
  private failed = false;
  private error: string | null = null;
  private inflight: Promise<boolean> | null = null;
  private wanted = false;
  private soon: Promise<void> | null = null;
  /** A round is between reading this computer's files and writing what it decided. */
  private busy = false;

  constructor(deps: SharedModelsDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get stateFile(): string { return join(this.deps.dir, "shared-models.json"); }
  /** What this computer's files held before the group's set replaced it, the last time it came to one. */
  private get replacedFile(): string { return join(this.deps.dir, "shared-models-replaced.json"); }
  private get borrowedDir(): string { return join(this.deps.dir, "shared-models"); }
  private get borrowedFile(): string { return join(this.borrowedDir, "sign-ins.json"); }

  private loadState(): State | null {
    if (this.stateCache !== undefined) return this.stateCache;
    let state: State | null = null;
    try {
      const value: unknown = JSON.parse(readFileSync(this.stateFile, "utf8"));
      if (isRecord(value) && value.v === 2 && typeof value.group === "string") {
        const doc = parseSharedDoc(value.doc);
        if (doc) {
          const seen: Record<string, string> = {};
          if (isRecord(value.seen)) for (const [key, text] of Object.entries(value.seen)) if (typeof text === "string") seen[key] = text;
          state = { group: value.group, doc, seen, shadowed: Array.isArray(value.shadowed) ? value.shadowed.filter((entry): entry is string => typeof entry === "string") : [] };
        }
      } else if (isRecord(value) && typeof value.source === "string") {
        // 0.9.9: this computer took its models from one other computer. That is over;
        // its own choices come back, and the copy of the other computer's files goes.
        this.legacy = parseModelSettings(value.previous);
        rmSync(this.stateFile, { force: true });
        rmSync(this.borrowedDir, { recursive: true, force: true });
      }
    } catch { /* no file: the group does not share, as far as this computer knows */ }
    this.stateCache = state;
    return state;
  }

  private writeState(state: State | null): void {
    this.stateCache = state;
    if (!state) {
      rmSync(this.stateFile, { force: true });
      return;
    }
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(this.stateFile, `${JSON.stringify({ v: 2, ...state }, null, 2)}\n`);
  }

  /** What this computer knows for `group`; what it knew for another group is forgotten. */
  private stateFor(group: SharedGroup): State {
    const state = this.loadState();
    if (state && state.group === group.id) return state;
    if (state) this.forget();
    return { group: group.id, doc: emptyDoc(), seen: {}, shadowed: [] };
  }

  /** Out of a group, or into another: nothing of the old one's set is this computer's business any more. Its files stay. */
  private forget(): void {
    const wasOn = this.isOn();
    this.writeState(null);
    this.setBorrowed({});
    this.syncedAt = null;
    this.error = null;
    if (wasOn) this.deps.changed?.("mode");
  }

  /** Whether the group shares its models, as far as this computer knows. Answers from disk, before the relay is up. */
  isOn(): boolean {
    const state = this.loadState();
    return !!state && isOn(state.doc);
  }

  /** How long ago the last round with the other computers was; Infinity before the first of this process. */
  staleness(): number {
    return this.syncedAt === null ? Infinity : this.now() - this.syncedAt;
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

  /** The computer whose sign-in for `provider` this computer uses; null when it uses none of another computer's. */
  borrowedFrom(provider: string): { id: string; name: string } | null {
    const entry = this.isOn() ? this.loadBorrowed()[provider] : undefined;
    return entry ? { id: entry.from, name: entry.fromName } : null;
  }

  status(): SharedModelsStatus {
    const on = this.isOn();
    return {
      on,
      syncedAt: this.syncedAt,
      error: this.error,
      borrowed: on ? Object.entries(this.loadBorrowed()).map(([provider, entry]) => ({ provider, from: entry.from, fromName: entry.fromName })) : [],
    };
  }

  /**
   * A round with the other computers unless the last one is younger than
   * `maxAgeMs`. Resolves to whether what this computer holds is that fresh.
   * One round at a time; after a failure the next unforced one waits.
   */
  async sync(maxAgeMs: number): Promise<boolean> {
    const now = this.now();
    if (this.syncedAt !== null && now - this.syncedAt <= maxAgeMs) return true;
    if (this.inflight) return this.inflight.catch(() => false);
    const gap = maxAgeMs <= 0 ? MIN_FORCED_GAP_MS : this.failed ? RETRY_AFTER_FAILURE_MS : 0;
    if (this.attemptedAt && now - this.attemptedAt < gap) return false;
    const group = this.deps.group();
    if (!group) {
      // In no group any more: what was the group's is forgotten. Not known: wait.
      if (group === null && this.loadState()) this.forget();
      this.attemptedAt = now;
      this.failed = true;
      return false;
    }
    return this.start(group);
  }

  private start(group: SharedGroup, intent?: "share" | "stop"): Promise<boolean> {
    this.attemptedAt = this.now();
    const run = this.round(group, intent).then(
      () => {
        this.failed = false;
        return true;
      },
      (error: unknown) => {
        this.failed = true;
        this.error = error instanceof Error ? error.message : String(error);
        if (intent) throw error;
        return false;
      },
    ).finally(() => {
      if (this.inflight === run) this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  /**
   * A round soon, whatever the gaps: something was changed on this computer, or
   * another computer said it has news. Runs after a round that is under way,
   * since that one may have read this computer's files before the change.
   */
  syncSoon(): void {
    this.wanted = true;
    if (this.soon) return;
    this.soon = (async () => {
      while (this.wanted) {
        this.wanted = false;
        if (this.inflight) await this.inflight.catch(() => undefined);
        const group = this.deps.group();
        if (!group) break;
        await this.start(group).catch(() => undefined);
      }
    })().finally(() => {
      this.soon = null;
    });
  }

  /** Start or stop sharing, for the whole group. Any computer of it may. */
  async setSharing(on: boolean): Promise<void> {
    const group = this.deps.group();
    if (group === undefined) throw new SharedModelsError("The relay is not connected. Try again when it is.");
    if (!group) throw new SharedModelsError("This computer is not in a device group.");
    if (this.inflight) await this.inflight.catch(() => undefined);
    await this.start(group, on ? "share" : "stop");
  }

  /** This computer's values compared with when it last looked: what differs was changed here, and is set now. */
  private fold(state: State, values: Record<string, unknown>, signedIn: ReadonlySet<string>, self: string): SharedDoc {
    const n = state.doc.clock + 1;
    let items: Record<string, SharedItem> | null = null;
    for (const key of keysOf(values, state.doc.items, state.seen)) {
      if (shadowedBy(signedIn, key)) continue;
      const value = values[key] ?? null;
      if (stable(value) === (state.seen[key] ?? "null")) continue;
      (items ??= { ...state.doc.items })[key] = { value, n, by: self };
    }
    return items ? { on: state.doc.on, items, clock: n } : state.doc;
  }

  private seenOf(values: Record<string, unknown>, doc: SharedDoc): Record<string, string> {
    const seen: Record<string, string> = {};
    for (const key of keysOf(values, doc.items)) seen[key] = stable(values[key] ?? null);
    return seen;
  }

  private async round(group: SharedGroup, intent?: "share" | "stop"): Promise<void> {
    if (this.legacy) {
      const previous = this.legacy;
      this.legacy = null;
      await this.deps.local.writeSettings(previous);
    }
    const asked = group.peers.filter((peer) => peer.online);
    const answers = (await Promise.all(asked.map(async (peer) => ({
      peer,
      answer: parseSharedAnswer(await this.deps.fetchAnswer(peer.id).catch(() => null)),
    }))));
    const silent = answers.filter((entry) => !entry.answer).map((entry) => entry.peer.name || "A computer");

    this.busy = true;
    try {
      await this.settle(group, intent, answers);
    } finally {
      this.busy = false;
    }
    this.syncedAt = this.now();
    this.error = silent.length > 0 ? `${silent.join(", ")} did not answer with the group's models. It may need an update.` : null;
  }

  /** The second half of a round: decide from this computer's files and the answers, write, remember. */
  private async settle(group: SharedGroup, intent: "share" | "stop" | undefined, answers: { peer: SharedGroup["peers"][number]; answer: SharedAnswer | null }[]): Promise<void> {
    // Up to the first write nothing waits: one state is read, compared and decided on.
    const state = this.stateFor(group);
    const wasOn = isOn(state.doc);
    const local = this.deps.local.read();
    const values = localValues(local);
    const signedIn = new Set(local.signedIn);
    const mine = intent === "stop"
      ? { on: { value: false, n: state.doc.clock + 1, by: group.self }, items: {}, clock: state.doc.clock + 1 }
      : wasOn ? this.fold(state, values, signedIn, group.self) : state.doc;
    let doc = mine;
    for (const entry of answers) if (entry.answer) doc = mergeDocs(doc, entry.answer.doc);

    /** What to write to this computer's files: item key to value. */
    const apply = new Map<string, unknown>();
    // Sharing that was stopped and started again is a new set: this computer comes to it like a new one.
    const sameSet = wasOn && isOn(doc) && doc.on.n === mine.on.n && doc.on.by === mine.on.by;
    if (sameSet) {
      for (const [key, item] of Object.entries(doc.items)) {
        if (shadowedBy(signedIn, key)) continue;
        const had = mine.items[key];
        if (!had || had.n !== item.n || had.by !== item.by) apply.set(key, item.value);
      }
      // A sign-in of this computer went away: the group's key for that provider is this computer's again.
      for (const provider of state.shadowed) {
        const key = `${KEY_PREFIX}${provider}`;
        if (!signedIn.has(provider) && live(doc, key) !== null) apply.set(key, live(doc, key));
      }
    } else if (isOn(doc) || intent === "share") {
      // This computer comes to a set that exists, or starts one. Where the set has
      // a value it counts; what only this computer has is added to it.
      const n = doc.clock + 1;
      if (!isOn(doc)) doc = { on: { value: true, n, by: group.self }, items: {}, clock: n };
      const items = { ...doc.items };
      for (const key of keysOf(values, doc.items)) {
        if (shadowedBy(signedIn, key)) continue;
        const shared = live(doc, key);
        if (shared !== null) apply.set(key, shared);
        else if (values[key] !== undefined) items[key] = { value: values[key], n, by: group.self };
      }
      doc = { on: doc.on, items, clock: Math.max(doc.clock, n) };
    }
    for (const [key, value] of apply) if (stable(value) === stable(values[key] ?? null)) apply.delete(key);
    // Coming to a set replaces what this computer had where the set has a value:
    // those values are kept aside once, in case they are wanted back.
    if (!sameSet && apply.size > 0) {
      const replaced = Object.fromEntries([...apply.keys()].filter((key) => values[key] !== undefined).map((key) => [key, values[key]]));
      if (Object.keys(replaced).length > 0) {
        mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
        writePrivateFileAtomicSync(this.replacedFile, `${JSON.stringify({ at: new Date(this.now()).toISOString(), replaced }, null, 2)}\n`);
      }
    }

    // The catalogs travel apart from their hash. Without the file that hash
    // names, this computer does not take that value yet: the next round asks again.
    let storeText: string | null = null;
    const storeHash = apply.get("store");
    if (typeof storeHash === "string") {
      for (const entry of answers) {
        if (!entry.answer || live(entry.answer.doc, "store") !== storeHash) continue;
        const text = await this.deps.fetchStore(entry.peer.id).catch(() => null);
        if (text !== null && text.length <= MAX_STORE && sha256(text) === storeHash) {
          storeText = text;
          break;
        }
      }
      if (storeText === null) {
        apply.delete("store");
        const items = { ...doc.items };
        if (mine.items.store) items.store = mine.items.store;
        else delete items.store;
        doc = { ...doc, items };
      }
    }

    let changed = false;
    let after = local;
    const seen = this.seenOf(values, doc);
    if (apply.size > 0) {
      await this.write(apply, storeText, local);
      changed = true;
      // Only what was written is looked at again: anything else that changed
      // meanwhile was changed here, and the next round must still see that.
      after = this.deps.local.read();
      const written = localValues(after);
      for (const key of apply.keys()) seen[key] = stable(written[key] ?? null);
    }
    const on = isOn(doc);
    this.writeState({
      group: group.id,
      doc,
      seen: on ? seen : {},
      shadowed: on ? after.signedIn.filter((provider) => live(doc, `${KEY_PREFIX}${provider}`) !== null) : [],
    });

    if (on) {
      const mineNow = new Set([...Object.keys(after.apiKeys), ...after.signedIn]);
      const answered = new Set(answers.filter((entry) => entry.answer).map((entry) => entry.peer.id));
      const before = this.loadBorrowed();
      const next: Record<string, Borrowed> = {};
      // The computer a sign-in was borrowed from stays the one asked, while it still gives it.
      for (const [provider, entry] of Object.entries(before)) {
        if (!mineNow.has(provider) && !answered.has(entry.from) && group.peers.some((peer) => peer.id === entry.from)) next[provider] = entry;
      }
      const prefer = (entry: { peer: { id: string } }, provider: string) => before[provider]?.from === entry.peer.id ? 0 : 1;
      for (const entry of answers) {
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

    if (on !== wasOn) this.deps.changed?.("mode");
    else if (changed) this.deps.changed?.("data");
    // A computer that lacks something this one knows asks now, instead of when it next needs a model.
    if (this.deps.poke) {
      for (const entry of answers) {
        if (entry.answer && stable(mergeDocs(entry.answer.doc, doc)) !== stable(entry.answer.doc)) this.deps.poke(entry.peer.id);
      }
    }
  }

  private async write(apply: Map<string, unknown>, storeText: string | null, local: LocalModels): Promise<void> {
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
    if (apply.has("store")) await this.deps.local.writeModelsStore(apply.get("store") === null ? null : storeText);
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

  /**
   * What this computer tells another computer of its group: the set as it knows
   * it, with what was changed here since it last looked, and its own sign-ins
   * to borrow. Null when it is in no group.
   */
  async answer(): Promise<SharedAnswer | null> {
    const group = this.deps.group();
    if (!group) return null;
    let state = this.stateFor(group);
    // Not while a round is deciding or writing: it would not see what is stamped here, and a
    // half-written set would read as changes made here.
    if (isOn(state.doc) && !this.busy) {
      const local = this.deps.local.read();
      const values = localValues(local);
      const doc = this.fold(state, values, new Set(local.signedIn), group.self);
      if (doc !== state.doc) {
        state = { ...state, doc, seen: this.seenOf(values, doc) };
        this.writeState(state);
      }
    }
    const on = isOn(state.doc);
    return {
      v: 2,
      computer: group.name,
      doc: on ? state.doc : { on: state.doc.on, items: {}, clock: state.doc.clock },
      signIns: on ? await this.deps.local.signIns() : {},
    };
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
