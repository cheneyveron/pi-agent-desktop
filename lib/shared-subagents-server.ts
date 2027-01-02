import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readAccountState } from "./relay/account";
import { relayPeerOf } from "./relay/mark";
import { fetchRelayPeerJson, getRelayConnector, relayFilesDir, requestRelayPeer } from "./relay/runtime";
import { currentSharedGroup, sharedModels } from "./shared-models-server";
import { localSubagentFiles, SharedSubagents } from "./shared-subagents";

/**
 * `SharedSubagents` wired to this server: the encrypted relay for asking the
 * other computers of the device group, and this computer's global
 * `agents/*.md` profiles and `agents/settings.json` as the files the set lives
 * in. On globalThis so route handlers and any other server module share one.
 *
 * The endpoint and state file are separate from Shared models: an older
 * version of the app knows neither, so it ignores the new items, keeps its
 * shared models exactly as before, and a new computer syncing with it never
 * loses its own subagent items.
 */

declare global {
  var __piWebSharedSubagents: SharedSubagents | undefined;
  var __piWebSharedSubagentsKicked: boolean | undefined;
  var __piWebSharedSubagentsKickTimer: ReturnType<typeof setTimeout> | undefined;
}

const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

export function sharedSubagents(): SharedSubagents {
  return globalThis.__piWebSharedSubagents ??= new SharedSubagents({
    dir: join(getAgentDir(), "pi-web"),
    group: currentSharedGroup,
    fetchAnswer: (peer) => fetchRelayPeerJson(peer, "/api/subagents/shared", { timeoutMs: 20_000, maxBytes: MAX_ANSWER_BYTES }),
    poke: (peer) => {
      void requestRelayPeer(peer, { method: "POST", url: "/api/subagents/shared", headers: [["content-length", "0"]] })
        .then((answer) => answer?.body.cancel())
        .catch(() => undefined);
    },
    // Once the group already shares models, the first round after the update
    // turns subagent sharing on for this computer (an explicit off stays off:
    // the state file then exists).
    defaultOnWhen: () => sharedModels().isOn(),
    local: localSubagentFiles(getAgentDir),
  });
}

/** Another computer of the group may ask these routes only through the encrypted relay session. */
export function sharedSubagentsPeerOnly(req: Request): Response | null {
  if (relayPeerOf(req)) return null;
  return Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
}

/** After a route changed this computer's profiles or subagent settings, tell the group now. */
export function sharedSubagentsChangedHere(): void {
  const shared = sharedSubagents();
  if (shared.isOn()) shared.syncSoon();
}

/**
 * Start the first subagent-sharing round when this computer is in a group and
 * its shared-models state says the group shares. Called when the server warms
 * up and when Settings opens; a no-op otherwise.
 */
export function kickSharedSubagents(): void {
  if (globalThis.__piWebSharedSubagentsKicked) return;
  // Only after a relay account exists: a server that never joined a group has nothing to do.
  if (!readAccountState(relayFilesDir())) return;
  if (!getRelayConnector()?.accountPeers()?.self) {
    // The relay may still be connecting at startup: try again shortly.
    if (!globalThis.__piWebSharedSubagentsKickTimer) {
      globalThis.__piWebSharedSubagentsKickTimer = setTimeout(() => {
        globalThis.__piWebSharedSubagentsKickTimer = undefined;
        kickSharedSubagents();
      }, 15_000);
      globalThis.__piWebSharedSubagentsKickTimer.unref?.();
    }
    return;
  }
  globalThis.__piWebSharedSubagentsKicked = true;
  void sharedSubagents().sync(10_000).then((ok) => {
    if (!ok) globalThis.__piWebSharedSubagentsKicked = false;
  }).catch(() => {
    globalThis.__piWebSharedSubagentsKicked = false;
  });
}
