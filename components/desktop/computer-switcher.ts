/** What `GET /api/relay/account` answers: this computer and the others of its device group. */
export interface Peers {
  self?: string;
  desktops?: { id: string; name: string }[];
}

/** The name the list gives the computer this page is served by, when the group has more than one. */
export function currentComputerName(peers: Peers | null): string | null {
  const desktops = peers?.desktops;
  if (!Array.isArray(desktops) || desktops.length < 2) return null;
  const own = desktops.find((desktop) => desktop.id === peers?.self);
  return typeof own?.name === "string" && own.name.trim() ? own.name : null;
}
