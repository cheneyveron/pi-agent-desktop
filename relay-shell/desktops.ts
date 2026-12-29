/**
 * The computers a paired phone can switch between, and what the Pi app keeps in
 * the browser for each of them. Every computer's app runs on the same origin (the
 * entry host), so its drafts, last-open session and similar state would mix:
 * on a switch they are set aside per computer. What describes the phone itself
 * (theme, language, text size) stays put.
 */

export interface DesktopEntry {
  id: string;
  name: string;
  /** The computer's Noise public key, base64url: what the phone checks it against. */
  noiseKey: string;
  online?: boolean;
}

const ID = /^[A-Za-z0-9_-]{16,64}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
export const MAX_DESKTOPS = 16;

/**
 * The list a computer sent (GET /api/relay/account), or null when it is not a
 * usable one. It comes through the encrypted session from a computer this phone
 * already trusts; a malformed entry is dropped, never repaired.
 */
export function parseDesktopList(value: unknown, current: string): DesktopEntry[] | null {
  if (!value || typeof value !== "object") return null;
  const { self, desktops } = value as { self?: unknown; desktops?: unknown };
  if (!Array.isArray(desktops) || desktops.length === 0) return null;
  // The answer must be about the computer we asked: it lists itself.
  if (self !== current) return null;
  const seen = new Set<string>();
  const list: DesktopEntry[] = [];
  for (const item of desktops.slice(0, MAX_DESKTOPS)) {
    if (!item || typeof item !== "object") continue;
    const { id, name, noiseKey, online } = item as Record<string, unknown>;
    if (typeof id !== "string" || !ID.test(id) || seen.has(id)) continue;
    if (typeof noiseKey !== "string" || !KEY.test(noiseKey)) continue;
    seen.add(id);
    list.push({
      id,
      name: typeof name === "string" && name.trim() ? name.trim().slice(0, 60) : "Computer",
      noiseKey,
      online: online === true,
    });
  }
  return list.some((desktop) => desktop.id === current) ? list : null;
}

/** Settings of the phone itself: the same whichever computer is open. */
const SHARED_KEYS = new Set([
  "pi-theme",
  "pi-locale",
  "pi-fonts",
  "pi-chat-content-width",
  "pi-chat-content-font-size",
  "pi-enter-send-mode",
  "pi-sound-enabled",
  "pi-quote-selection-enabled",
  "pi-diff-view-mode",
  "pi-thinking-expanded",
  "pi-sidebar-width",
  "pi-right-panel-width",
  "pi-file-tree-width",
]);

/** Whether a stored key belongs to one computer (anything not known to be the phone's own). */
export function isPerDesktopKey(key: string): boolean {
  return !SHARED_KEYS.has(key);
}

type StorageLike = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;

/** What storage holds for the computer that is open now. */
export function perDesktopState(storage: StorageLike): Record<string, string> {
  const state: Record<string, string> = {};
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key === null || !isPerDesktopKey(key)) continue;
    const value = storage.getItem(key);
    if (value !== null) state[key] = value;
  }
  return state;
}

/** Take one computer's state out of storage and put another's in; returns what was taken out. */
export function swapStorage(storage: StorageLike, incoming: Record<string, string> | null): Record<string, string> {
  const outgoing = perDesktopState(storage);
  for (const key of Object.keys(outgoing)) storage.removeItem(key);
  for (const [key, value] of Object.entries(incoming ?? {})) {
    if (!isPerDesktopKey(key)) continue;
    try {
      storage.setItem(key, value);
    } catch {
      // Over quota: the rest of that computer's state is dropped rather than failing the switch.
      break;
    }
  }
  return outgoing;
}
