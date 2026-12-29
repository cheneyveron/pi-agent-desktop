"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { currentComputerName, type Peers } from "./computer-switcher";

// Claimed by the desktop shell (src-tauri/src/backend.rs): it opens the native
// menu of this computer, the others of its device group and saved servers.
const BACKEND_SWITCHER_URL = "https://pi-desktop.invalid/backend-switcher";

/**
 * The sidebar's first row in the desktop app, once this computer shares a device
 * group with others (Settings › Remote relay): it names the computer whose
 * sessions the window is showing and opens the menu that switches to another.
 * Nothing in a browser or on a phone, and nothing for a computer on its own.
 */
export function ComputerSwitcherRow() {
  const { t } = useI18n();
  const [name, setName] = useState<string | null>(null);

  useEffect(() => {
    // The app's own window, or its window on another computer of the group.
    if (!window.__TAURI_INTERNALS__ && !window.__PI_REMOTE_BACKEND__) return;
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch("/api/relay/account", { cache: "no-store" });
        const peers = response.ok ? await response.json() as Peers : null;
        if (!cancelled) setName(currentComputerName(peers));
      } catch {
        // Keep what is shown: a dropped connection does not change which computer this is.
      }
    };
    void load();
    // The list changes rarely (a computer joins or is renamed); coming back to the window is often enough.
    window.addEventListener("focus", load);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", load);
    };
  }, []);

  if (!name) return null;
  return (
    <button
      type="button"
      className="sidebar-header-row sidebar-computer-row"
      data-backend-switcher
      data-no-drag
      aria-haspopup="menu"
      title={t("sidebar.switchComputer")}
      onClick={() => window.location.assign(BACKEND_SWITCHER_URL)}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4" />
      </svg>
      <span className="sidebar-scheduled-label">{name}</span>
      <svg className="sidebar-computer-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 10l4-4 4 4M8 14l4 4 4-4" />
      </svg>
    </button>
  );
}
