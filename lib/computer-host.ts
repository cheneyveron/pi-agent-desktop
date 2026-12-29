/**
 * What shows this page and can show another computer of the device group
 * instead: the desktop app (its own window, or the window it opens for another
 * computer) or the phone's entry page. A plain browser tab has neither, so the
 * sidebar then lists only this computer.
 *
 * The page asks; the host switches. The page of one computer never loads
 * another computer's page itself.
 */

declare global {
  interface Window {
    /** Set by the desktop shell in both of its windows (src-tauri/src/backend.rs). */
    __PI_COMPUTER_HOST__?: { viewer?: string };
  }
}

export interface ComputerHost {
  kind: "desktop" | "phone";
  /**
   * The computer the person is sitting at: its id in the desktop app's window
   * for another computer, undefined in the app's own window (this computer),
   * null on a phone (none of them).
   */
  viewer: string | null | undefined;
  /** Show `path` (`/`, `/?session=…`, `/?cwd=…`) of that computer. */
  open(computerId: string, path: string): void;
}

/** Claimed by the desktop shell: a navigation there is a request, never a page. */
export const OPEN_COMPUTER_URL = "https://pi-desktop.invalid/open-computer";

const COMPUTER_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** Only app pages, like the phone shell's `safeAppPath`. */
export function computerPath(target: { session?: string; cwd?: string }): string {
  if (target.cwd) return `/?cwd=${encodeURIComponent(target.cwd)}`;
  if (target.session) return `/?session=${encodeURIComponent(target.session)}`;
  return "/";
}

export function openComputerUrl(viewer: string | null | undefined, computerId: string, path: string): string {
  // Back on the computer the person sits at, the shell shows its own window again.
  const id = viewer && computerId === viewer ? "local" : computerId;
  return `${OPEN_COMPUTER_URL}?id=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}`;
}

type PhoneShell = { __piShellOpenComputer?: (computerId: string, path: string) => void };

export function detectComputerHost(target: Window = window): ComputerHost | null {
  const desktop = target.__PI_COMPUTER_HOST__;
  if (desktop && typeof desktop === "object") {
    const viewer = typeof desktop.viewer === "string" && COMPUTER_ID.test(desktop.viewer) ? desktop.viewer : undefined;
    return {
      kind: "desktop",
      viewer,
      open: (computerId, path) => {
        if (COMPUTER_ID.test(computerId)) target.location.assign(openComputerUrl(viewer, computerId, path));
      },
    };
  }
  // The phone's entry page frames the app from its own origin, so its function is reachable.
  try {
    if (target.parent !== target) {
      const open = (target.parent as unknown as PhoneShell).__piShellOpenComputer;
      if (typeof open === "function") {
        return {
          kind: "phone",
          viewer: null,
          open: (computerId, path) => {
            if (COMPUTER_ID.test(computerId)) open(computerId, path);
          },
        };
      }
    }
  } catch {
    // A frame of another origin: not the phone's entry page.
  }
  return null;
}
