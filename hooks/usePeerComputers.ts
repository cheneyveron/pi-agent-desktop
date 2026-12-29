"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { detectComputerHost, type ComputerHost } from "@/lib/computer-host";
import { arrangeComputers, peerProjectRows, type ComputerEntry } from "@/lib/peer-projects";
import { normalizeSessionUiState, type SessionUiState } from "@/lib/session-ui-state-shared";
import type { SessionInfo } from "@/lib/types";

/** What the sidebar knows about another computer of the device group. */
export interface PeerComputer extends ComputerEntry {
  /** null until its list arrived (or while it cannot be reached). */
  sessions: SessionInfo[] | null;
  running: ReadonlySet<string>;
  ui: SessionUiState | null;
}

export interface PeerComputers {
  /** null in a plain browser tab: nothing there could show another computer. */
  host: ComputerHost | null;
  /** Other computers listed above this computer's own projects, and below them. */
  before: PeerComputer[];
  after: PeerComputer[];
  /** This computer's name, when its own projects need one (seen from another computer or a phone). */
  selfLabel: string | null;
  /** How many projects the other computers add to the list, for the section's count. */
  projectCount: number;
}

const NONE: PeerComputers = { host: null, before: [], after: [], selfLabel: null, projectCount: 0 };
const ACCOUNT_REFRESH_MS = 30_000;
const RETRY_MS = 5_000;
const COMPUTER_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** The same API call, answered by that computer (app/api/relay/peers/[id]/x). */
export function peerApiUrl(computerId: string, path: string): string {
  return `/api/relay/peers/${computerId}/x${path}`;
}

interface Account {
  self: string;
  local: boolean;
  desktops: ComputerEntry[];
}

function parseAccount(value: unknown): Account | null {
  if (!value || typeof value !== "object") return null;
  const { self, local, desktops } = value as { self?: unknown; local?: unknown; desktops?: unknown };
  if (typeof self !== "string" || !Array.isArray(desktops)) return null;
  const list: ComputerEntry[] = [];
  for (const entry of desktops) {
    if (!entry || typeof entry !== "object") continue;
    const { id, name, online } = entry as { id?: unknown; name?: unknown; online?: unknown };
    if (typeof id !== "string" || !COMPUTER_ID.test(id)) continue;
    list.push({ id, name: typeof name === "string" && name.trim() ? name.trim() : "Computer", online: online === true });
  }
  return list.some((entry) => entry.id === self) && list.length > 1 ? { self, local: local === true, desktops: list } : null;
}

interface Feed {
  sessions: SessionInfo[] | null;
  running: ReadonlySet<string>;
  ui: SessionUiState | null;
}

/** One computer's list, kept current by its own event stream until `stop()`. */
function watchPeer(id: string, publish: (feed: Feed) => void): () => void {
  let stopped = false;
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let listVersion: number | null = null;
  let uiRevision: number | null | undefined;
  let listLoad = 0;
  const feed: Feed = { sessions: null, running: new Set(), ui: null };
  const emit = () => { if (!stopped) publish({ ...feed }); };

  const loadList = async () => {
    const load = ++listLoad;
    try {
      const response = await fetch(peerApiUrl(id, "/api/sessions"), { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json() as { sessions?: SessionInfo[]; sessionListVersion?: number; runningSessionIds?: string[] };
      if (stopped || load !== listLoad || !Array.isArray(data.sessions)) return;
      feed.sessions = data.sessions;
      if (typeof data.sessionListVersion === "number") listVersion = data.sessionListVersion;
      // Until the stream's first frame, the list's own running set is the best there is.
      if (!source || source.readyState !== EventSource.OPEN) feed.running = new Set(data.runningSessionIds ?? []);
      emit();
    } catch { /* the stream's retry asks again */ }
  };
  const loadUi = async () => {
    try {
      const response = await fetch(peerApiUrl(id, "/api/sessions/ui-state"), { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json() as { state?: unknown };
      const state = normalizeSessionUiState(data.state);
      if (stopped || !state) return;
      feed.ui = state;
      uiRevision = state.revision;
      emit();
    } catch { /* archived rows stay listed until the next try */ }
  };

  const connect = () => {
    if (stopped) return;
    source?.close();
    source = new EventSource(peerApiUrl(id, "/api/agent/running/events"));
    source.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data) as { type?: string; runningSessionIds?: string[]; sessionListVersion?: number; sessionUiStateRevision?: number | null };
        if (data.type === "running") {
          feed.running = new Set(data.runningSessionIds ?? []);
          emit();
        }
        if (typeof data.sessionListVersion === "number" && data.sessionListVersion !== listVersion) void loadList();
        if (typeof data.sessionUiStateRevision === "number" && data.sessionUiStateRevision !== uiRevision) void loadUi();
      } catch { /* a malformed frame */ }
    };
    source.onerror = () => {
      // 502 (the other computer went away) closes the stream for good: try again later.
      if (source?.readyState !== EventSource.CLOSED) return;
      if (retry) clearTimeout(retry);
      retry = setTimeout(connect, RETRY_MS);
    };
  };

  void loadList();
  void loadUi();
  connect();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    source?.close();
  };
}

/**
 * The other computers of this computer's device group, with their sessions, for
 * the sidebar's Projects list (docs/remote-relay.md, "One sidebar"). Empty
 * outside the desktop app and the phone's entry page, on a computer on its own,
 * and against a server too old to say who is asking.
 */
export function usePeerComputers(): PeerComputers {
  const [host, setHost] = useState<ComputerHost | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const [feeds, setFeeds] = useState<ReadonlyMap<string, Feed>>(() => new Map());
  const watchers = useRef(new Map<string, () => void>());

  useEffect(() => {
    const detected = detectComputerHost();
    if (!detected) return;
    setHost(detected);
    let cancelled = false;
    const load = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const response = await fetch("/api/relay/account", { cache: "no-store" });
        if (!response.ok || cancelled) return;
        setAccount(parseAccount(await response.json()));
      } catch { /* keep the list as it was */ }
    };
    void load();
    const timer = setInterval(load, ACCOUNT_REFRESH_MS);
    window.addEventListener("focus", load);
    document.addEventListener("visibilitychange", load);
    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", load);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);

  // One watcher per online computer; a computer that goes offline or leaves loses its rows.
  const wanted = useMemo(
    () => (account ? account.desktops.filter((entry) => entry.id !== account.self && entry.online).map((entry) => entry.id).sort().join(",") : ""),
    [account],
  );
  useEffect(() => {
    const ids = new Set(wanted ? wanted.split(",") : []);
    const running = watchers.current;
    for (const [id, stop] of running) {
      if (ids.has(id)) continue;
      stop();
      running.delete(id);
      setFeeds((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
    }
    for (const id of ids) {
      if (running.has(id)) continue;
      running.set(id, watchPeer(id, (feed) => setFeeds((previous) => new Map(previous).set(id, feed))));
    }
  }, [wanted]);
  useEffect(() => {
    const running = watchers.current;
    return () => {
      for (const stop of running.values()) stop();
      running.clear();
    };
  }, []);

  return useMemo(() => {
    if (!host || !account) return NONE;
    // The person sits at: the computer the desktop shell names, this one in its own window, none on a phone.
    const viewer = host.kind === "phone" ? null : host.viewer ?? (account.local ? account.self : null);
    const arranged = arrangeComputers(account.desktops, account.self, viewer);
    const withFeed = (entry: ComputerEntry): PeerComputer => {
      const feed = feeds.get(entry.id);
      return { ...entry, sessions: feed?.sessions ?? null, running: feed?.running ?? new Set(), ui: feed?.ui ?? null };
    };
    const before = arranged.before.map(withFeed);
    const after = arranged.after.map(withFeed);
    const projectCount = [...before, ...after].reduce(
      (count, computer) => count + (computer.sessions ? peerProjectRows(computer.sessions, computer.ui, computer.running).filter((row) => row.kind === "project").length : 0),
      0,
    );
    return {
      host,
      before,
      after,
      projectCount,
      selfLabel: arranged.labelSelf ? account.desktops.find((entry) => entry.id === account.self)?.name ?? null : null,
    };
  }, [host, account, feeds]);
}
