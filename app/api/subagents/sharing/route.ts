import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getRelayConnector } from "@/lib/relay/runtime";
import { SharedSetError } from "@/lib/shared-set";
import { kickSharedSubagents, sharedSubagents } from "@/lib/shared-subagents-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

function view() {
  const status = sharedSubagents().status();
  const peers = getRelayConnector()?.accountPeers() ?? { self: "", desktops: [] };
  return {
    /** Whether the device group shares one set of subagent profiles and subagent settings. */
    on: status.on,
    syncedAt: status.syncedAt,
    error: status.error,
    /** The other computers of the device group. */
    computers: peers.desktops.filter((desktop) => desktop.id !== peers.self).map(({ id, name, online }) => ({ id, name, online })),
  };
}

// GET /api/subagents/sharing - whether this computer's device group shares subagent profiles.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  // Asked when the settings open: a good moment for a round with the other computers.
  kickSharedSubagents();
  void sharedSubagents().sync(10_000);
  return Response.json(view(), { headers: NO_STORE });
}

// PUT /api/subagents/sharing  body: { on: boolean }
// For the whole group, from any computer of it, in that computer's own window.
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return Response.json({ error: "Sharing subagent profiles can only be turned on or off in a computer's own window." }, { status: 403 });
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let on: unknown;
  try {
    on = (await req.json() as { on?: unknown }).on;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof on !== "boolean") return Response.json({ error: "on must be a boolean" }, { status: 400 });
  try {
    await sharedSubagents().setSharing(on);
    return Response.json(view(), { headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: message }, { status: error instanceof SharedSetError ? 409 : 500, headers: NO_STORE });
  }
}
