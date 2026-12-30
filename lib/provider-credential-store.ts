import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { replaceFileAtomicSync } from "./atomic-file";
import type { ProviderCredentialType } from "@/lib/provider-listing";

const AUTH_FILE_WRITE_OPTIONS = { encoding: "utf-8" as const, mode: 0o600 };

export type CredentialRemovalResult =
  | { status: "removed" }
  | { status: "not_found" }
  | { status: "type_mismatch"; storedType: string };

function ensureAuthFile(authPath: string): void {
  const parent = dirname(authPath);
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (!existsSync(authPath)) {
    writeFileSync(authPath, "{}", AUTH_FILE_WRITE_OPTIONS);
    chmodSync(authPath, 0o600);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type CredentialUpdate<T> = { result: T; changed: boolean };

async function updateStoredCredentials<T>(
  authPath: string,
  update: (credentials: Record<string, unknown>) => CredentialUpdate<T> | Promise<CredentialUpdate<T>>,
): Promise<T> {
  ensureAuthFile(authPath);

  let lockCompromisedError: Error | undefined;
  const release = await lockfile.lock(authPath, {
    retries: {
      retries: 10,
      factor: 2,
      minTimeout: 100,
      maxTimeout: 10_000,
      randomize: true,
    },
    stale: 30_000,
    onCompromised: (error) => {
      lockCompromisedError = error;
    },
  });

  const throwIfCompromised = () => {
    if (lockCompromisedError) throw lockCompromisedError;
  };

  try {
    throwIfCompromised();
    // Read as pi's AuthStorage does: an empty file holds no credentials, and a
    // byte-order mark (Notepad, Windows PowerShell 5.1's UTF-8) is not JSON.
    const content = readFileSync(authPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed: unknown = content ? JSON.parse(content) : {};
    if (!isRecord(parsed)) throw new Error("Invalid auth.json: expected an object");

    // An update may wait (a sign-in being renewed); the lock is held meanwhile, as pi's AuthStorage holds it.
    const { result, changed } = await update(parsed);
    if (changed) {
      throwIfCompromised();
      replaceFileAtomicSync(authPath, JSON.stringify(parsed, null, 2), { mode: 0o600 });
      throwIfCompromised();
    }
    return result;
  } finally {
    try {
      await release();
    } catch {
      // The compromised-lock error above is more useful than an unlock error.
    }
  }
}

/** Store a provider credential without triggering a model-catalog refresh. */
export function storeProviderCredential(
  providerId: string,
  credential: Credential,
  authPath = join(getAgentDir(), "auth.json"),
): Promise<void> {
  return updateStoredCredentials(authPath, (credentials) => {
    credentials[providerId] = credential;
    return { result: undefined, changed: true };
  });
}

/**
 * Removes a provider credential only when its current stored type matches.
 *
 * The comparison and write share the same proper-lockfile lock used by pi's
 * AuthStorage, so a concurrent login cannot be deleted by a stale UI request.
 */
export async function removeStoredCredentialIfType(
  providerId: string,
  expectedType: ProviderCredentialType,
  authPath = join(getAgentDir(), "auth.json"),
): Promise<CredentialRemovalResult> {
  return updateStoredCredentials<CredentialRemovalResult>(authPath, (credentials) => {
    if (!Object.hasOwn(credentials, providerId)) {
      return { result: { status: "not_found" }, changed: false };
    }

    const credential = credentials[providerId];
    const storedType = isRecord(credential) && typeof credential.type === "string"
      ? credential.type
      : "unknown";
    if (storedType !== expectedType) {
      return { result: { status: "type_mismatch", storedType }, changed: false };
    }

    delete credentials[providerId];
    return { result: { status: "removed" }, changed: true };
  });
}

function readStoredCredentials(authPath: string): Record<string, unknown> {
  try {
    const content = readFileSync(authPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed: unknown = content ? JSON.parse(content) : {};
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function storedCredential(value: unknown): Credential | undefined {
  return isRecord(value) && (value.type === "api_key" || value.type === "oauth") ? value as unknown as Credential : undefined;
}

/**
 * auth.json as a credential store, for a caller that puts its own store in
 * front of it (lib/shared-models.ts). The SDK builds the same thing when it is
 * given no store, but does not export the class. Reads take the file as it is;
 * a write holds the lock pi's AuthStorage holds, for as long as `fn` runs, so a
 * sign-in is renewed by one process at a time.
 */
export function fileCredentialStore(authPath = join(getAgentDir(), "auth.json")): CredentialStore {
  return {
    read: async (providerId) => storedCredential(readStoredCredentials(authPath)[providerId]),
    list: async () => Object.entries(readStoredCredentials(authPath)).flatMap(([providerId, value]) => {
      const credential = storedCredential(value);
      return credential ? [{ providerId, type: credential.type }] : [];
    }),
    modify: (providerId, fn) => updateStoredCredentials<Credential | undefined>(authPath, async (credentials) => {
      const current = storedCredential(credentials[providerId]);
      const next = await fn(current);
      if (next === undefined) return { result: current, changed: false };
      credentials[providerId] = next;
      return { result: next, changed: true };
    }),
    delete: (providerId) => updateStoredCredentials<void>(authPath, (credentials) => {
      if (!Object.hasOwn(credentials, providerId)) return { result: undefined, changed: false };
      delete credentials[providerId];
      return { result: undefined, changed: true };
    }),
  };
}

/**
 * Set and remove API keys in one write. A provider that holds anything but an
 * API key (a sign-in) is left as it is: a key never replaces a sign-in, and
 * removing a key never signs anybody out.
 */
export function applyStoredApiKeys(
  set: Record<string, Credential>,
  remove: readonly string[],
  authPath = join(getAgentDir(), "auth.json"),
): Promise<void> {
  const isKey = (value: unknown) => isRecord(value) && value.type === "api_key";
  return updateStoredCredentials<void>(authPath, (credentials) => {
    let changed = false;
    for (const [providerId, credential] of Object.entries(set)) {
      if (Object.hasOwn(credentials, providerId) && !isKey(credentials[providerId])) continue;
      if (JSON.stringify(credentials[providerId]) === JSON.stringify(credential)) continue;
      credentials[providerId] = credential;
      changed = true;
    }
    for (const providerId of remove) {
      if (!Object.hasOwn(credentials, providerId) || !isKey(credentials[providerId])) continue;
      delete credentials[providerId];
      changed = true;
    }
    return { result: undefined, changed };
  });
}
