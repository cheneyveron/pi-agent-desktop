"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigSwitch } from "./SettingsUi";

/** `GET /api/models/sharing`: whether the device group shares one set of models (lib/shared-models.ts). */
interface ModelSharing {
  on: boolean;
  syncedAt: number | null;
  error: string | null;
  /** Sign-ins this computer uses from another computer of the group. */
  borrowed: { provider: string; computer: string; online: boolean }[];
  computers: { id: string; name: string; online: boolean }[];
}

const CHANGED_EVENT = "pi-web:model-sharing-changed";

function isModelSharing(value: unknown): value is ModelSharing {
  const candidate = value as ModelSharing | null;
  return typeof candidate === "object" && candidate !== null && typeof candidate.on === "boolean" && Array.isArray(candidate.computers) && Array.isArray(candidate.borrowed);
}

function useModelSharing(): { data: ModelSharing | null; set: (next: ModelSharing) => void } {
  const [data, setData] = useState<ModelSharing | null>(null);
  const reload = useCallback(async () => {
    try {
      const response = await fetch("/api/models/sharing", { cache: "no-store" });
      const next: unknown = response.ok ? await response.json() : null;
      // An older server has no such route: nothing to show.
      setData(isModelSharing(next) ? next : null);
    } catch {
      setData(null);
    }
  }, []);
  useEffect(() => {
    void reload();
    const onChanged = () => void reload();
    window.addEventListener(CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(CHANGED_EVENT, onChanged);
  }, [reload]);
  return { data, set: setData };
}

/** One line per sign-in that is another computer's: which, and whether that computer is there. */
function BorrowedLines({ borrowed }: { borrowed: ModelSharing["borrowed"] }) {
  const { t } = useI18n();
  return (
    <>
      {borrowed.map((entry) => (
        <span key={entry.provider} className="settings-option-hint" data-state={entry.online ? undefined : "off"}>
          {t(entry.online ? "relay.modelsBorrowed" : "relay.modelsBorrowedOffline", { provider: entry.provider, name: entry.computer })}
        </span>
      ))}
    </>
  );
}

/**
 * In Settings › Remote relay, with the computers of the device group: whether
 * the group shares one set of models. One switch for the whole group, on any
 * of its computers.
 */
export function SharedModelsRow({ local }: { local: boolean }) {
  const { t } = useI18n();
  const { data, set } = useModelSharing();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hintId = useId();
  if (!data || (data.computers.length === 0 && !data.on)) return null;

  const change = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/models/sharing", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(typeof (body as { error?: unknown } | null)?.error === "string" ? (body as { error: string }).error : `HTTP ${response.status}`);
        return;
      }
      if (isModelSharing(body)) set(body);
      window.dispatchEvent(new Event(CHANGED_EVENT));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="settings-option relay-models">
        <span className="settings-option-text">
          <span className="settings-option-title">{t("relay.modelsTitle")}</span>
          <span id={hintId} className="settings-option-hint">{t(data.on ? "relay.modelsHintOn" : "relay.modelsHintOff")}</span>
          {data.on && <BorrowedLines borrowed={data.borrowed} />}
          {data.on && data.error && <span className="settings-option-hint" data-state="off">{t("relay.modelsFailed")}</span>}
        </span>
        <ConfigSwitch checked={data.on} disabled={!local} loading={busy} label={t("relay.modelsTitle")} describedBy={hintId} onChange={(on) => void change(on)} />
      </div>
      {error && <span className="settings-option-hint relay-error" role="alert">{error}</span>}
    </>
  );
}


/** `GET /api/subagents/sharing`: whether the device group shares subagent profiles (lib/shared-subagents.ts). */
interface SubagentSharing {
  on: boolean;
  syncedAt: number | null;
  error: string | null;
  computers: { id: string; name: string; online: boolean }[];
}

const SUBAGENT_CHANGED_EVENT = "pi-web:subagent-sharing-changed";

function isSubagentSharing(value: unknown): value is SubagentSharing {
  const candidate = value as SubagentSharing | null;
  return typeof candidate === "object" && candidate !== null && typeof candidate.on === "boolean" && Array.isArray(candidate.computers);
}

function useSubagentSharing(): { data: SubagentSharing | null; set: (next: SubagentSharing) => void } {
  const [data, setData] = useState<SubagentSharing | null>(null);
  const reload = useCallback(async () => {
    try {
      const response = await fetch("/api/subagents/sharing", { cache: "no-store" });
      const next: unknown = response.ok ? await response.json() : null;
      // An older server has no such route: nothing to show.
      setData(isSubagentSharing(next) ? next : null);
    } catch {
      setData(null);
    }
  }, []);
  useEffect(() => {
    void reload();
    const onChanged = () => void reload();
    window.addEventListener(SUBAGENT_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(SUBAGENT_CHANGED_EVENT, onChanged);
  }, [reload]);
  return { data, set: setData };
}

/**
 * In Settings › Remote relay, beside Shared models: whether the group shares
 * one set of user-level subagent profiles and subagent settings. One switch
 * for the whole group, on any of its computers.
 */
export function SharedSubagentsRow({ local }: { local: boolean }) {
  const { t } = useI18n();
  const { data, set } = useSubagentSharing();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hintId = useId();
  if (!data || (data.computers.length === 0 && !data.on)) return null;

  const change = async (on: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/subagents/sharing", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(typeof (body as { error?: unknown } | null)?.error === "string" ? (body as { error: string }).error : `HTTP ${response.status}`);
        return;
      }
      if (isSubagentSharing(body)) set(body);
      window.dispatchEvent(new Event(SUBAGENT_CHANGED_EVENT));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="settings-option relay-subagents">
        <span className="settings-option-text">
          <span className="settings-option-title">{t("relay.subagentsTitle")}</span>
          <span id={hintId} className="settings-option-hint">{t(data.on ? "relay.subagentsHintOn" : "relay.subagentsHintOff")}</span>
          {data.on && data.error && <span className="settings-option-hint" data-state="off">{t("relay.subagentsFailed")}</span>}
        </span>
        <ConfigSwitch checked={data.on} disabled={!local} loading={busy} label={t("relay.subagentsTitle")} describedBy={hintId} onChange={(on) => void change(on)} />
      </div>
      {error && <span className="settings-option-hint relay-error" role="alert">{error}</span>}
    </>
  );
}

/** At the top of Settings › Models while the group shares its models: a change here is a change everywhere. */
export function SharedModelsBanner() {
  const { t } = useI18n();
  const { data } = useModelSharing();
  if (!data?.on) return null;
  return (
    <div className="enabled-models-banner shared-models-banner" role="note">
      <span className="enabled-models-banner-text">
        {t("models.sharedBanner")}
        {data.borrowed.map((entry) => (
          <span key={entry.provider} className="shared-models-banner-line">
            {t(entry.online ? "relay.modelsBorrowed" : "relay.modelsBorrowedOffline", { provider: entry.provider, name: entry.computer })}
          </span>
        ))}
      </span>
    </div>
  );
}
