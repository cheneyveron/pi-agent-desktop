"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { AppSelect } from "./AppSelect";

/** `GET /api/models/source`: where this computer's models come from (lib/shared-models.ts). */
interface ModelsSource {
  source: { id: string; name: string; online: boolean; inGroup: boolean } | null;
  syncedAt: number | null;
  error: string | null;
  computers: { id: string; name: string; online: boolean }[];
}

const CHANGED_EVENT = "pi-web:models-source-changed";

function isModelsSource(value: unknown): value is ModelsSource {
  return typeof value === "object" && value !== null && Array.isArray((value as ModelsSource).computers) && "source" in value;
}

function useModelsSource(): { data: ModelsSource | null; reload: () => Promise<void>; set: (next: ModelsSource) => void } {
  const [data, setData] = useState<ModelsSource | null>(null);
  const reload = useCallback(async () => {
    try {
      const response = await fetch("/api/models/source", { cache: "no-store" });
      const next: unknown = response.ok ? await response.json() : null;
      // An older server has no such route: nothing to show.
      setData(isModelsSource(next) ? next : null);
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
  return { data, reload, set: setData };
}

/**
 * In Settings › Remote relay, with the computers of the device group: whether
 * this computer uses its own sign-ins, keys and models, or another computer's.
 */
export function SharedModelsRow({ local }: { local: boolean }) {
  const { t } = useI18n();
  const { data, set } = useModelsSource();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!data || (data.computers.length === 0 && !data.source)) return null;

  const choose = async (id: string) => {
    if (busy || id === (data.source?.id ?? "")) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/models/source", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: id || null }),
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setError(typeof (body as { error?: unknown } | null)?.error === "string" ? (body as { error: string }).error : `HTTP ${response.status}`);
        return;
      }
      if (isModelsSource(body)) set(body);
      window.dispatchEvent(new Event(CHANGED_EVENT));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  const options = [
    { value: "", label: t("relay.modelsOwn") },
    ...data.computers.map((computer) => ({ value: computer.id, label: computer.name })),
    // A computer that left the group stays selectable only as what is chosen now.
    ...(data.source && !data.computers.some((computer) => computer.id === data.source!.id) ? [{ value: data.source.id, label: data.source.name }] : []),
  ];
  const hint = !data.source ? t("relay.modelsHint")
    : !data.source.inGroup ? t("relay.modelsGone", { name: data.source.name })
      : !data.source.online ? t("relay.modelsOffline", { name: data.source.name })
        : data.error ? t("relay.modelsFailed", { name: data.source.name })
          : t("relay.modelsFrom", { name: data.source.name });
  const problem = !!data.source && (!data.source.inGroup || !data.source.online || !!data.error);

  return (
    <>
      <div className="settings-option relay-models">
        <span className="settings-option-text">
          <span className="settings-option-title">{t("relay.modelsTitle")}</span>
          <span className="settings-option-hint" data-state={data.source ? (problem ? "off" : "online") : undefined}>{hint}</span>
        </span>
        <AppSelect
          className="settings-option-action relay-models-select"
          aria-label={t("relay.modelsTitle")}
          value={data.source?.id ?? ""}
          options={options}
          disabled={!local || busy}
          onValueChange={(id) => void choose(id)}
        />
      </div>
      {error && <span className="settings-option-hint relay-error" role="alert">{error}</span>}
    </>
  );
}

/** At the top of Settings › Models while the models are another computer's: they are changed there. */
export function SharedModelsBanner() {
  const { t } = useI18n();
  const { data } = useModelsSource();
  if (!data?.source) return null;
  return (
    <div className="enabled-models-banner shared-models-banner" role="note">
      <span className="enabled-models-banner-text">{t("models.sharedBanner", { name: data.source.name })}</span>
    </div>
  );
}
