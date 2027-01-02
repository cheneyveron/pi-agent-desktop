import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getRelayConnector } from "@/lib/relay/runtime";
import { SharedModelsError } from "@/lib/shared-models";
import { sharedModels } from "@/lib/shared-models-server";
import { kickSharedSubagents } from "@/lib/shared-subagents-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

function view() {
  const status = sharedModels().status();
  const peers = getRelayConnector()?.accountPeers() ?? { self: "", desktops: [] };
  return {
    /** Whether the device group shares one set of models. */
    on: status.on,
    syncedAt: status.syncedAt,
    error: status.error,
    /** Sign-ins this computer uses from another computer of the group. */
    borrowed: status.borrowed.map(({ provider, from, fromName }) => {
      const listed = peers.desktops.find((desktop) => desktop.id === from);
      return { provider, computer: listed?.name ?? fromName, online: listed?.online ?? false };
    }),
    /** The other computers of the device group. */
    computers: peers.desktops.filter((desktop) => desktop.id !== peers.self).map(({ id, name, online }) => ({ id, name, online })),
  };
}

// GET /api/models/sharing - whether this computer's device group shares its models.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  // Asked when the settings open: a good moment for a round with the other computers.
  kickSharedSubagents();
  void sharedModels().sync(10_000);
  return Response.json(view(), { headers: NO_STORE });
}

// PUT /api/models/sharing  body: { on: boolean }
// For the whole group, from any computer of it, in that computer's own window:
// it hands this computer's keys to the others, like the group's other settings.
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return Response.json({ error: "Sharing models can only be turned on or off in a computer's own window." }, { status: 403 });
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let on: unknown;
  try {
    on = (await req.json() as { on?: unknown }).on;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (typeof on !== "boolean") return Response.json({ error: "on must be a boolean" }, { status: 400 });
  try {
    await sharedModels().setSharing(on);
    return Response.json(view(), { headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: message }, { status: error instanceof SharedModelsError ? 409 : 500, headers: NO_STORE });
  }
}
