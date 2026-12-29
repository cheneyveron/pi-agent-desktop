import { isLocalRequest } from "@/lib/remote-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getRelayConnector } from "@/lib/relay/runtime";
import { SharedModelsError } from "@/lib/shared-models";
import { sharedModels } from "@/lib/shared-models-server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };

function view() {
  const shared = sharedModels();
  const state = shared.state();
  const peers = getRelayConnector()?.accountPeers() ?? { self: "", desktops: [] };
  const listed = state ? peers.desktops.find((desktop) => desktop.id === state.source) : undefined;
  return {
    /** The computer the models come from; null when they are this computer's own. */
    source: state ? { id: state.source, name: listed?.name ?? state.sourceName, online: listed?.online ?? false, inGroup: !!listed } : null,
    ...shared.status(),
    /** The other computers of the device group, to choose from. */
    computers: peers.desktops.filter((desktop) => desktop.id !== peers.self).map(({ id, name, online }) => ({ id, name, online })),
  };
}

// GET /api/models/source - where this computer's models come from.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  // Asked when the settings open: a good moment to ask the other computer again.
  if (sharedModels().state()) void sharedModels().sync(10_000);
  return Response.json(view(), { headers: NO_STORE });
}

// PUT /api/models/source  body: { source: "<computer id>" | null }
// Whose sign-ins and keys this computer uses is decided on this computer.
export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) return Response.json({ error: "Untrusted API request" }, { status: 403 });
  if (!isLocalRequest(req)) return Response.json({ error: "Where this computer's models come from can only be changed on this computer." }, { status: 403 });
  if (!hasJsonContentType(req)) return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  let source: unknown;
  try {
    source = (await req.json() as { source?: unknown }).source;
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const shared = sharedModels();
  try {
    if (source === null) {
      await shared.unfollow();
      return Response.json(view(), { headers: NO_STORE });
    }
    const peers = getRelayConnector()?.accountPeers();
    const target = typeof source === "string" && peers ? peers.desktops.find((desktop) => desktop.id === source && desktop.id !== peers.self) : undefined;
    if (!target) return Response.json({ error: "That computer is not in this computer's device group." }, { status: 404 });
    await shared.follow({ id: target.id, name: target.name });
    return Response.json(view(), { headers: NO_STORE });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({ error: message }, { status: error instanceof SharedModelsError ? 409 : 500, headers: NO_STORE });
  }
}
