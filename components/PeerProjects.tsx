"use client";

import { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { PeerComputer } from "@/hooks/usePeerComputers";
import { APP_PREF_KEYS, getPrefJson, removePref, setPrefJson } from "@/lib/app-prefs";
import { computerPath, type ComputerHost } from "@/lib/computer-host";
import { formatCompactRelativeTime, formatRelativeTime } from "@/lib/i18n/format";
import { peerProjectRows, type PeerProjectRows, type PeerSessionRow } from "@/lib/peer-projects";

const PAGE = 5;

function loadCollapsed(): Set<string> {
  const stored = getPrefJson<unknown>(APP_PREF_KEYS.collapsedPeerProjects);
  return new Set(Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === "string") : []);
}

/** The name of the computer a project lives on, beside the project's own name. */
export function ComputerTag({ name }: { name: string }) {
  const { t } = useI18n();
  return (
    <span className="sidebar-project-tree-computer" title={t("sidebar.onComputer", { name })}>
      {name}
    </span>
  );
}

function ComputerGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}

function PeerSession({ row, title, onOpen }: { row: PeerSessionRow; title: string; onOpen: () => void }) {
  const { locale, t } = useI18n();
  return (
    <div
      className={`session-item sidebar-peer-session${row.running ? " is-running" : ""}`}
      data-sidebar-tree-row
      role="treeitem"
      aria-selected={false}
      tabIndex={0}
      title={title}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        onOpen();
      }}
    >
      {row.running ? (
        <span className="sidebar-peer-session-glyph is-running" title={t("sidebar.agentRunning")} aria-label={t("sidebar.agentRunning")}>
          <svg className="session-running-spinner" width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-3.8-7.4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </span>
      ) : (
        <svg className="session-item-glyph" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-dim)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
        </svg>
      )}
      <span className="session-item-title">{row.title}</span>
      <div className="session-item-trailing">
        <span className="session-item-time" title={formatRelativeTime(row.modified, locale)}>
          {formatCompactRelativeTime(row.modified, locale)}
        </span>
      </div>
    </div>
  );
}

/**
 * The projects of other computers of the device group, in the sidebar's Projects
 * list (docs/remote-relay.md, "One sidebar"). Each project names its computer.
 * A row here only opens: the host (the desktop app, the phone's entry page) then
 * shows that computer, where the row has its menu and every other action.
 */
export function PeerProjects({ computers, host, query }: { computers: readonly PeerComputer[]; host: ComputerHost; query: string }) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [pages, setPages] = useState<Record<string, number>>({});
  // Read after mount: storage is empty on the server, and the first client render must match it.
  useEffect(() => { setCollapsed(loadCollapsed()); }, []);

  const toggle = useCallback((key: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      if (next.size === 0) removePref(APP_PREF_KEYS.collapsedPeerProjects);
      else setPrefJson(APP_PREF_KEYS.collapsedPeerProjects, [...next]);
      return next;
    });
    setPages((previous) => {
      if (!(key in previous)) return previous;
      const next = { ...previous };
      delete next[key];
      return next;
    });
  }, []);

  const renderProject = (computer: PeerComputer, project: PeerProjectRows) => {
    const key = `${computer.id}:${project.key}`;
    const searching = Boolean(query.trim());
    const isCollapsed = !searching && collapsed.has(key);
    const name = project.kind === "chats" ? t("sidebar.chats") : project.name;
    const limit = PAGE * ((pages[key] ?? 0) + 1);
    const visible = searching ? project.sessions : project.sessions.slice(0, limit);
    const hidden = project.sessions.length - visible.length;
    const root = project.root;
    return (
      <div key={key} className={`sidebar-project-tree-group sidebar-peer-project${isCollapsed ? " is-collapsed" : ""}`} data-computer={computer.id}>
        <div className="sidebar-project-tree-row">
          <button
            type="button"
            className="sidebar-project-tree-row-main"
            data-sidebar-tree-row
            role="treeitem"
            aria-selected={false}
            aria-expanded={!isCollapsed}
            aria-label={`${name} · ${computer.name}${root ? ` · ${root}` : ""}`}
            title={root ? `${root} · ${computer.name}` : computer.name}
            onClick={() => toggle(key)}
          >
            <span className="sidebar-project-tree-folder" aria-hidden="true">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                {isCollapsed ? (
                  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" fill="currentColor" fillOpacity="0.1" />
                ) : (
                  <path d="m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2" />
                )}
              </svg>
            </span>
            <span className="sidebar-project-tree-name">{name}</span>
            {/* The computer the person sits at needs no name, whichever computer's page draws it. */}
            {computer.id !== host.viewer && <ComputerTag name={computer.name} />}
            {isCollapsed && (
              <span className="sidebar-project-tree-count" title={t("sidebar.sessionCount", { count: project.sessions.length })}>
                ({project.sessions.length})
              </span>
            )}
            {isCollapsed && project.runningCount > 0 && (
              <span className="sidebar-project-tree-meta">
                <span className="sidebar-project-tree-chip is-running" title={t("sidebar.runningCount", { count: project.runningCount })}>
                  {project.runningCount}
                </span>
              </span>
            )}
          </button>
          {root && (
            <div className="sidebar-project-tree-row-actions" data-no-drag>
              <button
                type="button"
                className="sidebar-project-tree-action"
                onClick={() => host.open(computer.id, computerPath({ cwd: root }))}
                title={t("sidebar.newSessionTitle", { path: `${root} · ${computer.name}` })}
                aria-label={t("sidebar.newSessionTitle", { path: `${root} · ${computer.name}` })}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>
            </div>
          )}
        </div>
        {!isCollapsed && (
          <div className="sidebar-project-tree-children">
            {visible.map((row) => (
              <PeerSession
                key={row.id}
                row={row}
                title={`${row.title} · ${computer.name}`}
                onOpen={() => host.open(computer.id, computerPath({ session: row.id }))}
              />
            ))}
            {hidden > 0 && (
              <button
                type="button"
                className="sidebar-project-tree-show-more"
                onClick={() => setPages((previous) => ({ ...previous, [key]: (previous[key] ?? 0) + 1 }))}
              >
                {t("sidebar.showMoreSessions", { count: Math.min(PAGE, hidden) })}
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {computers.map((computer) => {
        // Nothing to list yet, or nothing it can be asked for: one quiet row that still opens it.
        if (!computer.online || !computer.sessions) {
          if (query.trim()) return null;
          return (
            <button
              key={computer.id}
              type="button"
              className={`sidebar-peer-computer${computer.online ? "" : " is-offline"}`}
              data-computer={computer.id}
              onClick={() => host.open(computer.id, "/")}
            >
              <span className="sidebar-project-tree-folder" aria-hidden="true"><ComputerGlyph /></span>
              <span className="sidebar-project-tree-name">{computer.name}</span>
              <span className="sidebar-peer-computer-state">
                {t(computer.online ? "sidebar.computerLoading" : "sidebar.computerOffline")}
              </span>
            </button>
          );
        }
        return peerProjectRows(computer.sessions, computer.ui, computer.running, query).map((project) => renderProject(computer, project));
      })}
    </>
  );
}
