import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";

/**
 * The device-group sharing engine (docs/remote-relay.md, "Shared models" and
 * "Shared subagents"). One set of values is shared by every computer of the
 * group: each value is an item carrying a counter and the computer that set it,
 * a later item wins wherever two computers meet, a removal is an item too, and
 * a round compares this computer's files with what it last saw.
 *
 * SharedModels and SharedSubagents are the two sets built on this engine; they
 * differ only in what their files are, which item kinds they understand, and
 * what happens after a round (borrowed sign-ins, backup directories).
 */

export interface SharedItem {
  value: unknown;
  n: number;
  /** The computer that set it. */
  by: string;
}

export interface SharedSetDoc {
  /** Whether the group shares (`value` true), and since when: an item older than this stamp is dead. */
  on: SharedItem;
  items: Record<string, SharedItem>;
  /** The highest counter seen anywhere. */
  clock: number;
}

export interface SharedGroup {
  id: string;
  self: string;
  name: string;
  peers: { id: string; name: string; online: boolean }[];
}

export interface SharedSetAnswer {
  v: 2;
  computer: string;
  doc: SharedSetDoc;
}

export interface SharedSetStatus {
  on: boolean;
  syncedAt: number | null;
  error: string | null;
}

export interface SharedSetLocal<L> {
  /** Synchronous: a round reads, compares and decides without anything changing under it. */
  read(): L;
  values(local: L): Record<string, unknown>;
  /** Whether `key` must not be folded or written on this computer (a sign-in standing in front of a shared key). */
  ignoredKey?(local: L, key: string): boolean;
  /** Counter for a value changed here; when absent, the next clock value is used. */
  revision?(local: L, key: string, value: unknown): number | undefined;
}

export interface SharedSetConfig<L> {
  /** `<agent dir>/pi-web`. */
  dir: string;
  /** State file name inside `dir`. */
  stateFile: string;
  /** Human name used in the "did not answer" error. */
  label: string;
  /** Item keys that are always compared, even when neither side has a value. */
  fixedKeys: readonly string[];
  /** This computer's files as the set sees them. */
  local: SharedSetLocal<L>;
  /**
   * This computer's device group as it is now. Null: it is in none. Undefined:
   * not known right now (the relay connection is not up), so nothing is decided.
   */
  group(): SharedGroup | null | undefined;
  /** The other computer's answer as parsed JSON; null when it cannot be reached or refuses. */
  fetchAnswer(peer: string): Promise<unknown | null>;
  /** Tell that computer there is news here, so it asks now. */
  poke?(peer: string): void;
  /** After what the lists are built from changed. "mode": sharing started/stopped. */
  changed?(kind: "mode" | "data"): void;
  /** When the state file is absent, start sharing automatically if this returns true. */
  defaultOnWhen?: () => boolean;
  /** A newcomer takes the set's value where both have one (models) or the newer one wins (subagents). */
  joinConflict?: "set" | "later";
  now?(): number;
}

interface State {
  group: string;
  doc: SharedSetDoc;
  /** Each value of this computer's files when they were last compared, as `stable` text. */
  seen: Record<string, string>;
  /** Keys whose shared value stood behind something local then. */
  shadowed: string[];
}

export interface SharedSetAnswerEntry<A extends SharedSetAnswer = SharedSetAnswer> {
  peer: SharedGroup["peers"][number];
  answer: A | null;
}

export interface SharedSetWriteContext<L, A extends SharedSetAnswer = SharedSetAnswer> {
  group: SharedGroup;
  doc: SharedSetDoc;
  mine: SharedSetDoc;
  wasOn: boolean;
  sameSet: boolean;
  apply: Map<string, unknown>;
  local: L;
  values: Record<string, unknown>;
  answers: SharedSetAnswerEntry<A>[];
  state: State;
}

export interface SharedSetAfterWriteContext<L, A extends SharedSetAnswer = SharedSetAnswer> extends SharedSetWriteContext<L, A> {
  after: L;
  changed: boolean;
  on: boolean;
}

export class SharedSetError extends Error {}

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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function later(a: SharedItem, b: SharedItem): boolean {
  return a.n > b.n || (a.n === b.n && a.by > b.by);
}

export const NEVER: SharedItem = { value: false, n: 0, by: "" };

export function emptyDoc(): SharedSetDoc {
  return { on: NEVER, items: {}, clock: 0 };
}

export function isOn(doc: SharedSetDoc): boolean {
  return doc.on.value === true;
}

/** Without what no longer counts: everything while the group does not share, and items from before it started to. */
export function pruned(doc: SharedSetDoc): SharedSetDoc {
  const items: Record<string, SharedItem> = {};
  let clock = Math.max(doc.clock, doc.on.n);
  for (const [key, item] of Object.entries(doc.items)) {
    clock = Math.max(clock, item.n);
    if (isOn(doc) && item.n >= doc.on.n) items[key] = item;
  }
  return { on: doc.on, items, clock };
}

export function live(doc: SharedSetDoc, key: string): unknown {
  const item = isOn(doc) ? doc.items[key] : undefined;
  return item && item.n >= doc.on.n ? item.value : null;
}

/** Both computers' knowledge in one: of every value, the one set later. */
export function mergeDocs(a: SharedSetDoc, b: SharedSetDoc): SharedSetDoc {
  const items: Record<string, SharedItem> = { ...a.items };
  for (const [key, item] of Object.entries(b.items)) {
    const mine = items[key];
    if (!mine || later(item, mine)) items[key] = item;
  }
  return pruned({ on: later(b.on, a.on) ? b.on : a.on, items, clock: Math.max(a.clock, b.clock) });
}

const COMPUTER_ID = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_ITEMS = 2000;

export function parseItemWith(
  key: string,
  raw: unknown,
  parseValue: (key: string, value: unknown) => unknown,
): SharedItem | null {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.n) || (raw.n as number) < 0) return null;
  if (typeof raw.by !== "string" || !(COMPUTER_ID.test(raw.by) || (raw.by === "" && raw.n === 0))) return null;
  const value = key === "on" ? (typeof raw.value === "boolean" ? raw.value : undefined) : (parseValue(key, raw.value));
  if (value === undefined) return null;
  return { value, n: raw.n as number, by: raw.by };
}

export function parseDocWith(
  value: unknown,
  parseValue: (key: string, value: unknown) => unknown,
): SharedSetDoc | null {
  if (!isRecord(value) || !isRecord(value.items)) return null;
  const on = parseItemWith("on", value.on, parseValue);
  if (!on) return null;
  const entries = Object.entries(value.items);
  if (entries.length > MAX_ITEMS) return null;
  const items: Record<string, SharedItem> = {};
  for (const [key, raw] of entries) {
    // An item this version does not understand is left out, not refused: a newer computer may know more kinds.
    const item = parseItemWith(key, raw, parseValue);
    if (item) items[key] = item;
  }
  const clock = Number.isSafeInteger(value.clock) && (value.clock as number) >= 0 ? value.clock as number : 0;
  return pruned({ on, items, clock });
}

export function parseAnswerWith<A extends SharedSetAnswer = SharedSetAnswer>(
  value: unknown,
  parseValue: (key: string, value: unknown) => unknown,
  parseExtra?: (raw: Record<string, unknown>) => Record<string, unknown>,
): A | null {
  if (!isRecord(value) || value.v !== 2) return null;
  const doc = parseDocWith(value.doc, parseValue);
  if (!doc) return null;
  return {
    v: 2,
    computer: typeof value.computer === "string" ? value.computer.slice(0, 80) : "",
    doc,
    ...(parseExtra ? parseExtra(value) : {}),
  } as A;
}

/**
 * Base class of the group's shared sets. Subclasses provide item validation,
 * the answer's extra fields, and how this computer's files are read and written.
 */
export class SharedSet<L, A extends SharedSetAnswer = SharedSetAnswer> {
  protected readonly config: SharedSetConfig<L>;
  protected stateCache: State | null | undefined;
  protected syncedAt: number | null = null;
  protected attemptedAt = 0;
  protected failed = false;
  protected error: string | null = null;
  protected inflight: Promise<boolean> | null = null;
  protected wanted = false;
  protected soon: Promise<void> | null = null;
  /** A round is between reading this computer's files and writing what it decided. */
  protected busy = false;

  constructor(config: SharedSetConfig<L>) {
    this.config = config;
  }

  protected now(): number {
    return this.config.now?.() ?? Date.now();
  }

  protected get stateFile(): string {
    return join(this.config.dir, this.config.stateFile);
  }

  protected get replacedFile(): string {
    return join(this.config.dir, this.config.stateFile.replace(/\.json$/, "-replaced.json"));
  }

  protected parseItemValue(_key: string, _value: unknown): unknown {
    void _key; void _value;
    return undefined;
  }

  protected parseAnswerValue(raw: unknown): A | null {
    return parseAnswerWith<A>(raw, (key, value) => this.parseItemValue(key, value));
  }

  /** Extra fields of the answer besides v/computer/doc (models: signIns). */
  protected async buildAnswerExtra(_group: SharedGroup, _doc: SharedSetDoc, _local: L): Promise<Record<string, unknown>> {
    void _group; void _doc; void _local;
    return {};
  }

  protected ignoredKey(local: L, key: string): boolean {
    return this.config.local.ignoredKey?.(local, key) ?? false;
  }

  protected revision(local: L, key: string, value: unknown): number | undefined {
    return this.config.local.revision?.(local, key, value);
  }

  /** Keys restored after a local override of a shared item went away (models sign-ins). */
  protected restoreShadowedKeys(_local: L, _shadowed: readonly string[], _doc: SharedSetDoc, _apply: Map<string, unknown>): void {
    void _local; void _shadowed; void _doc; void _apply;
  }

  protected shadowedKeys(_local: L, _doc: SharedSetDoc): string[] {
    void _local; void _doc;
    return [];
  }

  /** Called before a round writes; may adjust `apply` and returns the doc to keep (models catalogs). */
  protected async prepareWrite(ctx: SharedSetWriteContext<L, A>): Promise<SharedSetDoc> {
    return ctx.doc;
  }

  protected async writeApply(_apply: Map<string, unknown>, _ctx: SharedSetWriteContext<L, A>): Promise<void> {
    void _apply; void _ctx;
  }

  /** After the files and state were written; returns whether anything changed for listeners. */
  protected async afterWrite(_ctx: SharedSetAfterWriteContext<L, A>): Promise<boolean> {
    void _ctx;
    return false;
  }

  protected async beforeRound(): Promise<void> {}

  protected backupReplaced(replaced: Record<string, unknown>, at: number): void {
    if (Object.keys(replaced).length === 0) return;
    mkdirSync(this.config.dir, { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(this.replacedFile, `${JSON.stringify({ at: new Date(at).toISOString(), replaced }, null, 2)}\n`);
  }

  protected handleLegacyState(_value: unknown): void {
    void _value;
  }

  protected errorFor(message: string): Error {
    return new SharedSetError(message);
  }

  protected loadState(): State | null {
    if (this.stateCache !== undefined) return this.stateCache;
    let state: State | null = null;
    try {
      const value: unknown = JSON.parse(readFileSync(this.stateFile, "utf8"));
      if (isRecord(value) && value.v === 2 && typeof value.group === "string") {
        const doc = parseDocWith(value.doc, (key, item) => this.parseItemValue(key, item));
        if (doc) {
          const seen: Record<string, string> = {};
          if (isRecord(value.seen)) for (const [key, text] of Object.entries(value.seen)) if (typeof text === "string") seen[key] = text;
          state = {
            group: value.group,
            doc,
            seen,
            shadowed: Array.isArray(value.shadowed) ? value.shadowed.filter((entry): entry is string => typeof entry === "string") : [],
          };
        }
      } else if (value !== null && value !== undefined) {
        this.handleLegacyState(value);
        state = null;
      }
    } catch { /* no file: the group does not share, as far as this computer knows */ }
    this.stateCache = state;
    return state;
  }

  protected writeState(state: State | null): void {
    this.stateCache = state;
    if (!state) {
      rmSync(this.stateFile, { force: true });
      return;
    }
    mkdirSync(this.config.dir, { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(this.stateFile, `${JSON.stringify({ v: 2, ...state }, null, 2)}\n`);
  }

  /** Whether this computer has any state for a set (an explicit off also counts). */
  hasState(): boolean {
    return this.loadState() !== null;
  }

  /** What this computer knows for `group`; what it knew for another group is forgotten. */
  protected stateFor(group: SharedGroup): State {
    const state = this.loadState();
    if (state && state.group === group.id) return state;
    if (state) this.forget();
    return { group: group.id, doc: emptyDoc(), seen: {}, shadowed: [] };
  }

  /** Out of a group, or into another: nothing of the old one's set is this computer's business any more. Its files stay. */
  protected forget(): void {
    const wasOn = this.isOn();
    this.writeState(null);
    this.setBorrowedOnForget();
    this.syncedAt = null;
    this.error = null;
    if (wasOn) this.config.changed?.("mode");
  }

  protected setBorrowedOnForget(): void {}

  /** Whether the group shares its set, as far as this computer knows. Answers from disk, before the relay is up. */
  isOn(): boolean {
    const state = this.loadState();
    return !!state && isOn(state.doc);
  }

  /** How long ago the last round with the other computers was; Infinity before the first of this process. */
  staleness(): number {
    return this.syncedAt === null ? Infinity : this.now() - this.syncedAt;
  }

  status(): SharedSetStatus {
    return { on: this.isOn(), syncedAt: this.syncedAt, error: this.error };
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
    const group = this.config.group();
    if (!group) {
      // In no group any more: what was the group's is forgotten. Not known: wait.
      if (group === null && this.loadState()) this.forget();
      this.attemptedAt = now;
      this.failed = true;
      return false;
    }
    // A group that already shares its models starts sharing subagents on the
    // first round after the update: the state file is absent until then.
    if (!this.loadState() && this.config.defaultOnWhen?.()) return this.start(group, "share");
    return this.start(group);
  }

  protected start(group: SharedGroup, intent?: "share" | "stop"): Promise<boolean> {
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
        const group = this.config.group();
        if (!group) break;
        await this.start(group).catch(() => undefined);
      }
    })().finally(() => {
      this.soon = null;
    });
  }

  /** Start or stop sharing, for the whole group. Any computer of it may. */
  async setSharing(on: boolean): Promise<void> {
    const group = this.config.group();
    if (group === undefined) throw this.errorFor("The relay is not connected. Try again when it is.");
    if (!group) throw this.errorFor("This computer is not in a device group.");
    if (this.inflight) await this.inflight.catch(() => undefined);
    await this.start(group, on ? "share" : "stop");
  }

  /** This computer's values compared with when it last looked: what differs was changed here, and is set now. */
  protected fold(state: State, values: Record<string, unknown>, local: L, self: string): SharedSetDoc {
    const base = state.doc.clock + 1;
    let items: Record<string, SharedItem> | null = null;
    let clock = state.doc.clock;
    for (const key of keysOf(this.config.fixedKeys, values, state.doc.items, state.seen)) {
      if (this.ignoredKey(local, key)) continue;
      const value = values[key] ?? null;
      if (stable(value) === (state.seen[key] ?? "null")) continue;
      const rev = value === null ? undefined : this.revision(local, key, value);
      const n = Math.max(base, rev ?? 0);
      clock = Math.max(clock, n);
      (items ??= { ...state.doc.items })[key] = { value, n, by: self };
    }
    return items ? { on: state.doc.on, items, clock } : state.doc;
  }

  protected seenOf(values: Record<string, unknown>, doc: SharedSetDoc): Record<string, string> {
    const seen: Record<string, string> = {};
    for (const key of keysOf(this.config.fixedKeys, values, doc.items)) seen[key] = stable(values[key] ?? null);
    return seen;
  }

  protected async round(group: SharedGroup, intent?: "share" | "stop"): Promise<void> {
    await this.beforeRound();
    const asked = group.peers.filter((peer) => peer.online);
    const answers: SharedSetAnswerEntry<A>[] = await Promise.all(asked.map(async (peer) => ({
      peer,
      answer: this.parseAnswerValue(await this.config.fetchAnswer(peer.id).catch(() => null)),
    })));
    const silent = answers.filter((entry) => !entry.answer).map((entry) => entry.peer.name || "A computer");

    this.busy = true;
    try {
      await this.settle(group, intent, answers);
    } finally {
      this.busy = false;
    }
    this.syncedAt = this.now();
    this.error = silent.length > 0 ? `${silent.join(", ")} did not answer with the group's ${this.config.label}. It may need an update.` : null;
  }

  /** The second half of a round: decide from this computer's files and the answers, write, remember. */
  protected async settle(group: SharedGroup, intent: "share" | "stop" | undefined, answers: SharedSetAnswerEntry<A>[]): Promise<void> {
    // Up to the first write nothing waits: one state is read, compared and decided on.
    const state = this.stateFor(group);
    const wasOn = isOn(state.doc);
    const local = this.config.local.read();
    const values = this.config.local.values(local);
    const mine = intent === "stop"
      ? { on: { value: false, n: state.doc.clock + 1, by: group.self }, items: {}, clock: state.doc.clock + 1 }
      : wasOn ? this.fold(state, values, local, group.self) : state.doc;
    let doc = mine;
    for (const entry of answers) if (entry.answer) doc = mergeDocs(doc, entry.answer.doc);

    /** What to write to this computer's files: item key to value. */
    const apply = new Map<string, unknown>();
    // Sharing that was stopped and started again is a new set: this computer comes to it like a new one.
    const sameSet = wasOn && isOn(doc) && doc.on.n === mine.on.n && doc.on.by === mine.on.by;
    const laterWins = this.config.joinConflict === "later";
    if (sameSet) {
      for (const [key, item] of Object.entries(doc.items)) {
        if (this.ignoredKey(local, key)) continue;
        const had = mine.items[key];
        if (!had || had.n !== item.n || had.by !== item.by) apply.set(key, item.value);
      }
      // Something local stood in front of a shared item and went away: the shared value applies now.
      this.restoreShadowedKeys(local, state.shadowed, doc, apply);
    } else if (isOn(doc) || intent === "share") {
      // This computer comes to a set that exists, or starts one. Where the set has
      // a value it counts (models), or the newer value counts (subagent profiles);
      // what only this computer has is added to it.
      const fallbackN = doc.clock + 1;
      const startedHere = !isOn(doc) && intent === "share";
      if (!isOn(doc)) doc = { on: { value: true, n: fallbackN, by: group.self }, items: {}, clock: fallbackN };
      const items = { ...doc.items };
      let maxN = doc.clock;
      let usedRevision = false;
      for (const key of keysOf(this.config.fixedKeys, values, doc.items)) {
        if (this.ignoredKey(local, key)) continue;
        const localValue = values[key];
        const sharedItem = isOn(doc) ? doc.items[key] : undefined;
        const liveItem = sharedItem && sharedItem.n >= doc.on.n ? sharedItem : undefined;
        const shared = liveItem ? liveItem.value : null;
        if (shared !== null) {
          if (laterWins && localValue !== undefined) {
            const rev = this.revision(local, key, localValue) ?? 0;
            const candidate: SharedItem = { value: localValue, n: Math.max(doc.on.n, rev, 1), by: group.self };
            if (!liveItem || later(candidate, liveItem)) {
              items[key] = candidate;
              maxN = Math.max(maxN, candidate.n);
              usedRevision = true;
            } else {
              apply.set(key, shared);
            }
          } else {
            apply.set(key, shared);
          }
        } else if (liveItem && laterWins) {
          // The set holds a removal item. A local copy that is newer wins back;
          // otherwise the removal reaches this newcomer too. A fresh set has no
          // removal items, so the first round never deletes anything.
          if (localValue !== undefined) {
            const rev = this.revision(local, key, localValue) ?? 0;
            const candidate: SharedItem = { value: localValue, n: Math.max(doc.on.n, rev, 1), by: group.self };
            if (later(candidate, liveItem)) {
              items[key] = candidate;
              maxN = Math.max(maxN, candidate.n);
              usedRevision = true;
            } else {
              apply.set(key, null);
            }
          }
        } else if (localValue !== undefined) {
          const rev = startedHere ? this.revision(local, key, localValue) : undefined;
          const n = rev === undefined ? fallbackN : Math.max(doc.on.n, rev, 1);
          items[key] = { value: localValue, n, by: group.self };
          maxN = Math.max(maxN, n);
          if (rev !== undefined) usedRevision = true;
        }
      }
      doc = { on: doc.on, items, clock: usedRevision ? Math.max(doc.clock, maxN) : Math.max(doc.clock, fallbackN) };
    }
    for (const [key, value] of apply) if (stable(value) === stable(values[key] ?? null)) apply.delete(key);
    // Coming to a set replaces what this computer had where the set has a value:
    // those values are kept aside once, in case they are wanted back.
    if (!sameSet && apply.size > 0) {
      const replaced = Object.fromEntries([...apply.keys()].filter((key) => values[key] !== undefined).map((key) => [key, values[key]]));
      this.backupReplaced(replaced, this.now());
    }

    const ctx: SharedSetWriteContext<L, A> = { group, doc, mine, wasOn, sameSet, apply, local, values, answers, state };
    doc = await this.prepareWrite(ctx);
    ctx.doc = doc;

    let changed = false;
    let after = local;
    const seen = this.seenOf(values, doc);
    if (apply.size > 0) {
      await this.writeApply(apply, { ...ctx, doc });
      changed = true;
      // Only what was written is looked at again: anything else that changed
      // meanwhile was changed here, and the next round must still see that.
      after = this.config.local.read();
      const written = this.config.local.values(after);
      for (const key of apply.keys()) seen[key] = stable(written[key] ?? null);
    }
    const on = isOn(doc);
    this.writeState({
      group: group.id,
      doc,
      seen: on ? seen : {},
      shadowed: on ? this.shadowedKeys(after, doc) : [],
    });

    const afterChanged = await this.afterWrite({
      ...ctx,
      doc,
      after,
      changed,
      on,
    });
    if (afterChanged) changed = true;

    if (on !== wasOn) this.config.changed?.("mode");
    else if (changed) this.config.changed?.("data");
    // A computer that lacks something this one knows asks now, instead of when it next needs it.
    if (this.config.poke) {
      for (const entry of answers) {
        if (entry.answer && stable(mergeDocs(entry.answer.doc, doc)) !== stable(entry.answer.doc)) this.config.poke(entry.peer.id);
      }
    }
  }

  /**
   * What this computer tells another computer of its group: the set as it knows
   * it, with what was changed here since it last looked. Null when it is in no group.
   */
  async answer(): Promise<A | null> {
    const group = this.config.group();
    if (!group) return null;
    let state = this.stateFor(group);
    // Not while a round is deciding or writing: it would not see what is stamped here, and a
    // half-written set would read as changes made here.
    if (isOn(state.doc) && !this.busy) {
      const local = this.config.local.read();
      const values = this.config.local.values(local);
      const doc = this.fold(state, values, local, group.self);
      if (doc !== state.doc) {
        state = { ...state, doc, seen: this.seenOf(values, doc) };
        this.writeState(state);
      }
    }
    const on = isOn(state.doc);
    const extra = await this.buildAnswerExtra(group, state.doc, this.config.local.read());
    return {
      v: 2,
      computer: group.name,
      doc: on ? state.doc : { on: state.doc.on, items: {}, clock: state.doc.clock },
      ...extra,
    } as A;
  }
}

const FRESH_MS = 60_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const MIN_FORCED_GAP_MS = 2_000;
export { FRESH_MS };

function keysOf(fixed: readonly string[], ...sources: Record<string, unknown>[]): string[] {
  const keys = new Set<string>(fixed);
  for (const source of sources) for (const key of Object.keys(source)) keys.add(key);
  return [...keys];
}

export { keysOf };
