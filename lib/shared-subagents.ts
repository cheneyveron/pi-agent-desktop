import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomicSync } from "./atomic-file";
import {
  isRecord,
  parseAnswerWith,
  parseDocWith,
  SharedSet,
  SharedSetError,
  type SharedGroup,
  type SharedSetAnswer,
  type SharedSetConfig,
  type SharedSetDoc,
  type SharedSetWriteContext,
} from "./shared-set";

/**
 * Shared subagent profiles for the device group (docs/remote-relay.md, "Shared
 * subagents"). Built on the same engine as Shared models (lib/shared-set.ts):
 * item values with a counter and the computer that set them, later wins item by
 * item, a removal is an item too, a round compares files with what was last
 * seen, and what the set replaced is kept in a backup directory.
 *
 * Shared items:
 *   profile:<name>          one user-level profile file (~/.pi/agent/agents/<name>.md), raw text
 *   setting:builtInEnabled  the built-in sub-agents switch
 *   builtin:<name>          one built-in profile switched off (its authored name)
 *
 * Never shared: project/workspace profiles (.pi/agents, .agents/agents), the
 * machine-local `maxConcurrent`, `version`, or any unknown key in
 * agents/settings.json. A profile's per-model override, tools, MCP switch and
 * skill/extension lists travel inside its profile file item. There is no
 * separate "default agent" setting in agents/settings.json today: the default
 * subagent_type is general-purpose while that built-in is enabled, which is
 * covered by `builtin:general-purpose`.
 */

export const SHARED_PROFILE_PREFIX = "profile:";
export const SHARED_BUILTIN_PREFIX = "builtin:";
export const SHARED_BUILTIN_ENABLED = "setting:builtInEnabled";

export const MAX_SHARED_PROFILE_BYTES = 256 * 1024;
export const MAX_SHARED_PROFILES = 100;
export const MAX_SHARED_SETTINGS_BYTES = 256 * 1024;
export const MAX_SHARED_ITEM_TEXT = 512;

/** A clean profile name (no path parts, no whitespace, no NUL). */
export const SHARED_PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHARED_KEY_NAME = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export function cleanProfileKeyName(name: string): string | null {
  if (!SHARED_PROFILE_NAME.test(name)) return null;
  return name.toLowerCase();
}

export interface LocalSubagentProfileFile {
  name: string;
  text: string;
  mtime: number;
}

export interface LocalSubagentSettings {
  exists: boolean;
  mtime: number;
  builtInEnabled: boolean;
  disabledBuiltIns: string[];
}

export interface LocalSubagentSnapshot {
  /** By lowercased clean profile name. */
  profiles: Record<string, LocalSubagentProfileFile>;
  settings: LocalSubagentSettings;
}

export interface LocalSubagentWriteContext {
  local: LocalSubagentSnapshot;
  backup: (replaced: Record<string, unknown>, at: number) => void;
}

export interface LocalSubagentFiles {
  read(): LocalSubagentSnapshot;
  write(apply: Map<string, unknown>, context: LocalSubagentWriteContext): Promise<void>;
}

export type SharedSubagentsAnswer = SharedSetAnswer;

export interface SharedSubagentsDeps {
  /** `<agent dir>/pi-web`. */
  dir: string;
  group(): SharedGroup | null | undefined;
  fetchAnswer(peer: string): Promise<unknown | null>;
  poke?(peer: string): void;
  changed?(kind: "mode" | "data"): void;
  /** True while the group already shares its models: the first round turns subagent sharing on. */
  defaultOnWhen?: () => boolean;
  local: LocalSubagentFiles;
  now?(): number;
}

const FIXED_KEYS = [SHARED_BUILTIN_ENABLED] as const;


function readDisabled(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key) || name.length > MAX_SHARED_ITEM_TEXT) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

/** The item values of one local snapshot. */
export function localSubagentValues(local: LocalSubagentSnapshot): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [key, profile] of Object.entries(local.profiles)) values[`${SHARED_PROFILE_PREFIX}${key}`] = profile.text;
  values[SHARED_BUILTIN_ENABLED] = local.settings.builtInEnabled;
  for (const name of local.settings.disabledBuiltIns) {
    values[`${SHARED_BUILTIN_PREFIX}${name.toLowerCase()}`] = name;
  }
  return values;
}

/** Validate one shared item value as this version reads it; undefined when it is not understood. */
export function parseSubagentItemValue(key: string, value: unknown): unknown {
  if (value === null) return null;
  if (key.startsWith(SHARED_PROFILE_PREFIX)) {
    const name = key.slice(SHARED_PROFILE_PREFIX.length);
    if (!SHARED_KEY_NAME.test(name)) return undefined;
    if (typeof value !== "string" || value.length > MAX_SHARED_PROFILE_BYTES || value.includes("\0")) return undefined;
    return value;
  }
  if (key === SHARED_BUILTIN_ENABLED) return typeof value === "boolean" ? value : undefined;
  if (key.startsWith(SHARED_BUILTIN_PREFIX)) {
    const suffix = key.slice(SHARED_BUILTIN_PREFIX.length);
    if (!SHARED_KEY_NAME.test(suffix)) return undefined;
    if (typeof value !== "string" || !SHARED_PROFILE_NAME.test(value) || value.length > MAX_SHARED_ITEM_TEXT) return undefined;
    if (value.toLowerCase() !== suffix) return undefined;
    return value;
  }
  return undefined;
}

export function parseSharedSubagentsDoc(value: unknown): SharedSetDoc | null {
  return parseDocWith(value, parseSubagentItemValue);
}

export function parseSharedSubagentsAnswer(value: unknown): SharedSubagentsAnswer | null {
  const parsed = parseAnswerWith<SharedSubagentsAnswer>(value, parseSubagentItemValue);
  if (!parsed) return null;
  const profiles = Object.keys(parsed.doc.items).filter((key) => key.startsWith(SHARED_PROFILE_PREFIX));
  if (profiles.length > MAX_SHARED_PROFILES) return null;
  let total = 0;
  for (const key of profiles) {
    const item = parsed.doc.items[key];
    if (typeof item.value === "string") total += item.value.length;
  }
  if (total > MAX_SHARED_PROFILES * MAX_SHARED_PROFILE_BYTES) return null;
  return parsed;
}

export class SharedSubagentsError extends SharedSetError {}

export class SharedSubagents extends SharedSet<LocalSubagentSnapshot, SharedSubagentsAnswer> {
  private readonly deps: SharedSubagentsDeps;
  private backupCounter = 0;

  constructor(deps: SharedSubagentsDeps) {
    const config: SharedSetConfig<LocalSubagentSnapshot> = {
      dir: deps.dir,
      stateFile: "shared-subagents.json",
      label: "shared subagent profiles",
      fixedKeys: FIXED_KEYS,
      group: deps.group,
      fetchAnswer: deps.fetchAnswer,
      poke: deps.poke,
      changed: deps.changed,
      defaultOnWhen: deps.defaultOnWhen,
      joinConflict: "later",
      now: deps.now,
      local: {
        read: () => deps.local.read(),
        values: localSubagentValues,
        revision: (local, key) => {
          if (key.startsWith(SHARED_PROFILE_PREFIX)) {
            return local.profiles[key.slice(SHARED_PROFILE_PREFIX.length)]?.mtime ?? 0;
          }
          return local.settings.exists ? local.settings.mtime : 0;
        },
      },
    };
    super(config);
    this.deps = deps;
  }

  protected override errorFor(message: string): Error {
    return new SharedSubagentsError(message);
  }

  protected override parseItemValue(key: string, value: unknown): unknown {
    return parseSubagentItemValue(key, value);
  }

  protected override parseAnswerValue(raw: unknown): SharedSubagentsAnswer | null {
    return parseSharedSubagentsAnswer(raw);
  }

  /** The backup directory: one subdirectory per replaced set, private, with each replaced profile file. */
  protected override backupReplaced(replaced: Record<string, unknown>, at: number): void {
    if (Object.keys(replaced).length === 0) return;
    const base = join(this.deps.dir, "shared-subagents-replaced");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const stamp = new Date(at).toISOString().replace(/[:.]/g, "-");
    let dir = join(base, stamp);
    if (existsSync(dir)) {
      this.backupCounter += 1;
      dir = join(base, `${stamp}-${this.backupCounter}`);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(join(dir, "replaced.json"), `${JSON.stringify({ at: new Date(at).toISOString(), replaced }, null, 2)}\n`);
    for (const [key, value] of Object.entries(replaced)) {
      if (!key.startsWith(SHARED_PROFILE_PREFIX) || typeof value !== "string") continue;
      const name = key.slice(SHARED_PROFILE_PREFIX.length);
      if (!SHARED_KEY_NAME.test(name)) continue;
      writePrivateFileAtomicSync(join(dir, `${name}.md`), value);
    }
  }

  protected override async writeApply(apply: Map<string, unknown>, ctx: SharedSetWriteContext<LocalSubagentSnapshot, SharedSubagentsAnswer>): Promise<void> {
    // On a join, settle() already backed up what the set replaced before calling us.
    if (ctx.sameSet) {
      const replaced: Record<string, unknown> = {};
      for (const key of apply.keys()) if (ctx.values[key] !== undefined) replaced[key] = ctx.values[key];
      this.backupReplaced(replaced, this.now());
    }
    await this.deps.local.write(apply, { local: ctx.local, backup: (replaced, at) => this.backupReplaced(replaced, at) });
  }
}

/** Reading and writing this computer's global subagent files (used by lib/shared-subagents-server.ts). */
export function localSubagentFiles(agentDir: () => string): LocalSubagentFiles {
  const agentsDir = () => join(agentDir(), "agents");
  const settingsPath = () => join(agentsDir(), "settings.json");
  return {
    read(): LocalSubagentSnapshot {
      const dir = agentsDir();
      const profiles: Record<string, LocalSubagentProfileFile> = {};
      if (existsSync(dir)) {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
          const name = entry.name.slice(0, -3);
          const key = cleanProfileKeyName(name);
          if (!key) continue;
          const path = join(dir, entry.name);
          const stat = statSync(path, { throwIfNoEntry: false });
          if (!stat?.isFile() || stat.size > MAX_SHARED_PROFILE_BYTES) continue;
          try {
            profiles[key] = { name, text: readFileSync(path, "utf8"), mtime: Math.max(1, Math.floor(stat.mtimeMs)) };
          } catch { /* unreadable file: leave it alone */ }
        }
      }
      const path = settingsPath();
      const stat = statSync(path, { throwIfNoEntry: false });
      let saved: Record<string, unknown> = {};
      let mtime = 0;
      let exists = false;
      if (stat?.isFile()) {
        if (stat.size > MAX_SHARED_SETTINGS_BYTES) throw new Error("Subagent settings file is too large to share");
        const raw = readFileSync(path, "utf8");
        if (raw.trim()) {
          const parsed: unknown = JSON.parse(raw);
          if (!isRecord(parsed)) throw new Error("Invalid subagent settings: expected an object");
          saved = parsed;
        }
        exists = true;
        mtime = Math.max(1, Math.floor(stat.mtimeMs));
      }
      const settings: LocalSubagentSettings = {
        exists,
        mtime,
        builtInEnabled: saved.builtInEnabled === true,
        disabledBuiltIns: readDisabled(saved.disabledBuiltIns),
      };
      return { profiles, settings };
    },
    async write(apply) {
      const dir = agentsDir();
      const profileWrites: [string, string | null][] = [];
      const settingsApply = new Map<string, unknown>();
      for (const [key, value] of apply) {
        if (key.startsWith(SHARED_PROFILE_PREFIX)) {
          const name = key.slice(SHARED_PROFILE_PREFIX.length);
          if (!SHARED_KEY_NAME.test(name)) continue;
          if (value !== null && (typeof value !== "string" || value.length > MAX_SHARED_PROFILE_BYTES)) continue;
          profileWrites.push([name, value]);
        } else if (key === SHARED_BUILTIN_ENABLED || key.startsWith(SHARED_BUILTIN_PREFIX)) {
          settingsApply.set(key, value);
        }
      }
      if (profileWrites.length > 0) {
        mkdirSync(dir, { recursive: true });
        for (const [name, value] of profileWrites) {
          const path = join(dir, `${name}.md`);
          if (value === null) {
            if (existsSync(path)) unlinkSync(path);
          } else {
            writePrivateFileAtomicSync(path, value);
          }
        }
      }
      if (settingsApply.size > 0) {
        mkdirSync(dir, { recursive: true });
        const path = settingsPath();
        let stored: Record<string, unknown> = {};
        if (existsSync(path)) {
          const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
          if (!isRecord(parsed)) throw new Error("Invalid subagent settings: expected an object");
          stored = parsed;
        }
        let disabled = readDisabled(stored.disabledBuiltIns);
        for (const [key, value] of settingsApply) {
          if (key === SHARED_BUILTIN_ENABLED) {
            if (value === null) delete stored.builtInEnabled;
            else stored.builtInEnabled = value === true;
            continue;
          }
          const name = value === null ? key.slice(SHARED_BUILTIN_PREFIX.length) : String(value);
          if (value === null) {
            disabled = disabled.filter((entry) => entry.toLowerCase() !== name.toLowerCase());
          } else if (!disabled.some((entry) => entry.toLowerCase() === name.toLowerCase())) {
            disabled.push(name);
          }
        }
        if (disabled.length > 0) stored.disabledBuiltIns = disabled;
        else delete stored.disabledBuiltIns;
        if (stored.version === undefined) stored.version = 1;
        writePrivateFileAtomicSync(path, JSON.stringify(stored, null, 2));
      }
    },
  };
}
