// The sidebar's rows for another computer of the device group, from that
// computer's own session list and pin/archive state. Pure, so the sidebar and
// its tests share it.

import { pinnedFirst } from "./chat-groups.ts";
import { getProjectDisplayNames } from "./project-display.ts";
import { groupByProject } from "./project-group.ts";
import { orderProjects } from "./project-order.ts";
import { storedProjectName, type SessionUiState } from "./session-ui-state-shared.ts";
import { buildSessionTree } from "./sidebar-session-nodes.ts";
import { skillExpansionToCommand } from "./slash-display.ts";
import type { SessionInfo } from "./types";

export interface PeerSessionRow {
  id: string;
  title: string;
  modified: string;
  running: boolean;
}

export interface PeerProjectRows {
  /** Unique within its computer: the project root, or "chats". */
  key: string;
  kind: "project" | "chats";
  /** The folder to start a new session in; the chat workspace has none to offer. */
  root: string | null;
  /** Empty for the chats group: the caller names it in the reader's language. */
  name: string;
  sessions: PeerSessionRow[];
  runningCount: number;
}

export interface ComputerEntry {
  id: string;
  name: string;
  online: boolean;
}

function basename(path: string): string {
  const trimmed = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const index = trimmed.lastIndexOf("/");
  return index === -1 ? trimmed || path : trimmed.slice(index + 1) || path;
}

export function peerSessionTitle(session: Pick<SessionInfo, "id" | "name" | "firstMessage">): string {
  const first = session.firstMessage ?? "";
  const shown = skillExpansionToCommand(first) ?? first;
  return session.name || shown.slice(0, 50) || session.id.slice(0, 12);
}

/**
 * One computer's projects as that computer's own sidebar orders them (its saved
 * order, pinned projects first), without what it has archived. Subagent runs
 * and side chats stay under their parent there, so only family roots are rows.
 * `query` filters by title, like the sidebar's own search box.
 */
export function peerProjectRows(
  sessions: readonly SessionInfo[],
  ui: SessionUiState | null,
  running: ReadonlySet<string>,
  query = "",
): PeerProjectRows[] {
  const archivedSessions = new Set<string>();
  const archivedRoots = new Set<string>();
  const pinnedRoots = new Set<string>();
  if (ui) {
    for (const [id, entry] of Object.entries(ui.sessions)) if (entry.archivedAt !== undefined) archivedSessions.add(id);
    for (const entry of Object.values(ui.archivedProjects ?? {})) archivedRoots.add(entry.root);
    for (const entry of Object.values(ui.projects)) pinnedRoots.add(entry.root);
  }
  // A scheduled task's runs sit under Scheduled on that computer, not in its projects.
  sessions = sessions.filter((session) => session.relation?.kind !== "scheduled");
  const needle = query.trim().toLowerCase();
  const rows = (list: readonly SessionInfo[]): PeerSessionRow[] => buildSessionTree([...list])
    .filter((node) => !archivedSessions.has(node.session.id))
    .map((node) => ({
      id: node.session.id,
      title: peerSessionTitle(node.session),
      modified: node.session.modified,
      // A family counts as running while any of its runs is.
      running: running.has(node.session.id) || node.children.some((child) => running.has(child.session.id)),
    }))
    .filter((row) => !needle || row.title.toLowerCase().includes(needle));

  const out: PeerProjectRows[] = [];
  const chats = rows(sessions.filter((session) => session.workspaceKind === "chat"));
  if (chats.length > 0) {
    out.push({ key: "chats", kind: "chats", root: null, name: "", sessions: chats, runningCount: chats.filter((row) => row.running).length });
  }
  const groups = pinnedFirst(
    orderProjects(groupByProject([...sessions]), ui?.projectOrder).filter((group) => !archivedRoots.has(group.projectRoot)),
    (group) => pinnedRoots.has(group.projectRoot),
  );
  // Named as that computer's sidebar names them: two folders called the same get their parents.
  const names = getProjectDisplayNames(groups.map((group) => group.projectRoot));
  for (const group of groups) {
    const list = rows(group.sessions);
    // A search hides projects with no match; otherwise an emptied project keeps its row.
    if (needle && list.length === 0) continue;
    out.push({
      key: group.projectRoot,
      kind: "project",
      root: group.projectRoot,
      name: (ui && storedProjectName(ui, group.projectRoot)) || names.get(group.projectRoot) || basename(group.projectRoot),
      sessions: list,
      runningCount: list.filter((row) => row.running).length,
    });
  }
  return out;
}

/**
 * Where each computer of the group goes in the Projects list, the same whichever
 * computer's page draws it: the one the person sits at first, then the others by
 * name. `self` is the computer this page belongs to; its own projects are drawn
 * by the sidebar itself, between `before` and `after`.
 */
export function arrangeComputers<T extends ComputerEntry>(
  computers: readonly T[],
  self: string,
  viewer: string | null,
): { before: T[]; after: T[]; labelSelf: boolean } {
  const rank = (computer: ComputerEntry) => (viewer && computer.id === viewer ? 0 : 1);
  const sorted = [...computers].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const index = sorted.findIndex((computer) => computer.id === self);
  if (index === -1) return { before: [], after: sorted, labelSelf: false };
  return {
    before: sorted.slice(0, index),
    after: sorted.slice(index + 1),
    // "This computer" needs no name; anywhere else (another computer's window, a phone) it does.
    labelSelf: viewer !== self,
  };
}
